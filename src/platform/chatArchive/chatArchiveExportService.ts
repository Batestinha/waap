import { archiveLinkPreviewSchema } from '../transport/archiveMessageContent';
import type { MessageMarks } from '../chatState/messageMarkerReads';
import { archiveAvatarToken } from './archiveAvatarChoice';
import type { DeliveryTick } from '../chatState/chatStateStore';
import { ARCHIVE_DELIVERY_FRAME_HASH, ARCHIVE_DELIVERY_FRAME_SCRIPT } from './chatArchiveDeliveryFrame';
import { archiveDeliveryLabels } from './chatArchivePendingFrame';
import { createHash } from 'node:crypto';
import { archiveCopy } from '@topomare/archive-ui/copy';
import { whatsAppFormattingCss, whatsAppTextHtml } from '@topomare/archive-ui/whatsapp-format';
import type { ChatArchiveExportFormat, ChatArchiveExportOverflowStrategy, ChatArchiveExportCompleteness, ChatArchiveExportMessageRange, ChatArchiveExportCoverage, ChatArchiveExportDocument, ChatArchiveExportDocumentPart, ChatArchiveExportDocumentSet, ChatArchiveExportSummary, ChatArchiveExportTooLargeDetails } from '../../../packages/plugin-sdk/src/chat-archive';
export type { ChatArchiveExportFormat, ChatArchiveExportOverflowStrategy, ChatArchiveExportCompleteness, ChatArchiveExportMessageRange, ChatArchiveExportCoverage, ChatArchiveExportDocument, ChatArchiveExportDocumentPart, ChatArchiveExportDocumentSet, ChatArchiveExportSummary, ChatArchiveExportTooLargeDetails } from '../../../packages/plugin-sdk/src/chat-archive';
import { ChatArchiveExportTooLargeError, isChatArchiveExportTooLargeError, isGroupHistorySystemMessageType } from '../../../packages/plugin-sdk/src/chat-archive';
export { ChatArchiveExportTooLargeError, isChatArchiveExportTooLargeError } from '../../../packages/plugin-sdk/src/chat-archive';
import {
  type ChatArchiveMediaSummary,
  type ChatArchiveSearchResult,
  type ChatArchiveService
} from './chatArchiveService';
import { ChatArchiveAccessService } from './chatArchiveAccessService';
import {
  buildChatArchiveTranscript,
  chatArchiveReactionLineKey,
  type ChatArchiveTranscriptIdentity,
  type ChatArchiveTranscriptMessage
} from './chatArchiveTranscript';
import { promptOptionLabels, type ChatArchiveLocationSummary, type ChatArchiveObjectView } from './chatArchiveObjectView';
import { isChatArchiveRowVisible } from './chatArchiveVisibility';
import {
  archivedStickerPackActionLabel,
  archivedStickerPackCloseLabel,
  archivedStickerPackCountLabel,
  archivedStickerPackCreatedByLabel,
  archivedStickerPackSelectedLabel,
  archivedStickerPackViewLabel,
  retainedWebpStickerPack
} from './archivedStickerSend';
import {
  ARCHIVE_AVATAR_DATA_URL,
  CHAT_ARCHIVE_HTML_ENHANCEMENT_SCRIPT,
  chatArchiveHtmlContentSecurityPolicy
} from './chatArchiveHtmlEnhancement';
import puppeteer from 'puppeteer';
import sharp from 'sharp';

export type ChatArchivePdfRenderer = (html: string) => Promise<Buffer>;
const DEFAULT_PDF_RENDER_CONCURRENCY = 1;
const MAX_PDF_RENDER_CONCURRENCY = 4;
const DEFAULT_EMBEDDED_MEDIA_MAX_BYTES = 48 * 1024 * 1024;
const PDF_PREVIEW_EDGE_PIXELS = 480;
const PDF_PREVIEW_MAX_INPUT_PIXELS = 40_000_000;
const PDF_PREVIEW_MAX_TOTAL_PIXELS = 20_000_000;
export const MAX_EMBEDDED_AVATAR_DATA_URL_CHARS = 2 * 1024 * 1024;
const ESTIMATED_ARCHIVE_DOCUMENT_STRUCTURAL_CHARACTERS = 64 * 1024;
export const DEFAULT_CHAT_ARCHIVE_EXPORT_MAX_MESSAGES = 20_000;
export const MAX_CHAT_ARCHIVE_EXPORT_MESSAGES = 20_000;
export const MAX_CHAT_ARCHIVE_EXPORT_ESTIMATED_RENDER_CHARACTERS = 128 * 1024 * 1024;
/** @deprecated HTML archive sets now contain exactly one internally paginated document. */
export const DEFAULT_CHAT_ARCHIVE_HTML_TIMELINE_ENTRIES_PER_PART = 500;
/** @deprecated HTML archive sets now contain exactly one internally paginated document. */
export const MAX_CHAT_ARCHIVE_HTML_TIMELINE_ENTRIES_PER_PART = 2_000;
export const DEFAULT_CHAT_ARCHIVE_HTML_TIMELINE_ENTRIES_PER_PAGE = 50;
/** @deprecated Use MAX_CHAT_ARCHIVE_EXPORT_ESTIMATED_RENDER_CHARACTERS. */
export const MAX_CHAT_ARCHIVE_HTML_SET_ESTIMATED_RENDER_CHARACTERS = 256 * 1024 * 1024;
/** @deprecated HTML archive sets no longer aggregate multiple buffers. */
export const MAX_CHAT_ARCHIVE_HTML_SET_BUFFER_BYTES = 256 * 1024 * 1024;
/** @deprecated HTML archive sets now contain exactly one document. */
export const MAX_CHAT_ARCHIVE_HTML_SET_PARTS = 100;
const SAFE_INLINE_ARCHIVE_MEDIA_MIME_TYPES = new Set([
  'image/avif',
  'image/bmp',
  'image/gif',
  'image/jpeg',
  'image/png',
  'image/webp',
  'audio/aac',
  'audio/flac',
  'audio/mp4',
  'audio/mpeg',
  'audio/ogg',
  'audio/wav',
  'audio/webm',
  'audio/x-m4a',
  'audio/x-wav',
  'video/mp4',
  'video/mpeg',
  'video/ogg',
  'video/quicktime',
  'video/webm',
  'video/x-m4v'
]);

export function normalizedArchiveMediaMimeType(value: string | null | undefined): string {
  const normalized = value?.split(';', 1)[0]?.trim().toLowerCase();
  return normalized && /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/.test(normalized)
    ? normalized
    : 'application/octet-stream';
}

export function isSafeInlineArchiveMediaMimeType(value: string | null | undefined): boolean {
  return SAFE_INLINE_ARCHIVE_MEDIA_MIME_TYPES.has(normalizedArchiveMediaMimeType(value));
}

export interface ChatArchiveExportInput {
  scopeId?: string | undefined;
  snapshotAt?: Date | undefined;
  query?: string | undefined;
  order?: 'asc' | 'desc' | undefined;
  locale?: 'en' | 'pt-PT' | undefined;
  actorWid: string;
  viewerIdentityIds?: readonly string[] | undefined;
  chatId: string;
  format?: ChatArchiveExportFormat | undefined;
  since?: Date | undefined;
  until?: Date | undefined;
  skipAuthorization?: boolean | undefined;
  maxBytes?: number | undefined;
  /**
   * Maximum primary archived messages in this synchronous export. When omitted,
   * the platform safety maximum applies. Timeline events do not consume this limit.
   */
  maxMessages?: number | undefined;
  /**
   * Requests the complete retained transcript without the ordinary synchronous
   * message-count ceiling. Render-size and delivery-size safety checks still
   * fail closed; this option never truncates the transcript.
   */
  fullTranscript?: boolean | undefined;
  /**
   * `truncate_oldest` keeps the newest messages; `truncate_newest` keeps the oldest.
   * With `maxBytes`, `truncate_oldest` also removes the oldest messages until the
   * one rendered document fits. The default is `reject`, which never silently
   * creates a partial export.
   */
  overflowStrategy?: ChatArchiveExportOverflowStrategy | undefined;
  maxEmbeddedMediaBytes?: number | undefined;
  linkedMediaUrlForId?: ((mediaId: string) => string) | undefined;
  /**
   * @deprecated HTML exports are always one complete, internally paginated
   * document. The field remains accepted for callers compiled against the former
   * multipart API, but it no longer changes document boundaries.
   */
  maxTimelineEntriesPerPart?: number | undefined;
}

export interface ChatArchiveExportMessageLimitDetails {
  filename: string;
  mimeType: string;
  chatTitle: string;
  format: ChatArchiveExportFormat;
  totalMessageCount: number;
  maxMessages: number;
}

export class ChatArchiveExportMessageLimitError extends Error {
  readonly code = 'archive_export_message_limit_exceeded' as const;
  readonly statusCode = 422 as const;
  readonly filename: string;
  readonly mimeType: string;
  readonly chatTitle: string;
  readonly format: ChatArchiveExportFormat;
  readonly totalMessageCount: number;
  readonly maxMessages: number;

  constructor(details: ChatArchiveExportMessageLimitDetails) {
    super(
      `Archive export ${details.filename} contains ${details.totalMessageCount} messages and exceeds the ${details.maxMessages}-message synchronous export limit.`
    );
    this.name = 'ChatArchiveExportMessageLimitError';
    this.filename = details.filename;
    this.mimeType = details.mimeType;
    this.chatTitle = details.chatTitle;
    this.format = details.format;
    this.totalMessageCount = details.totalMessageCount;
    this.maxMessages = details.maxMessages;
  }
}

export function isChatArchiveExportMessageLimitError(error: unknown): error is ChatArchiveExportMessageLimitError {
  return error instanceof ChatArchiveExportMessageLimitError;
}

export interface ChatArchiveExportRenderLimitDetails {
  filename: string;
  mimeType: string;
  chatTitle: string;
  format: ChatArchiveExportFormat;
  messageCount: number;
  estimatedCharacters: number;
  maxEstimatedCharacters: number;
}

export class ChatArchiveExportRenderLimitError extends Error {
  readonly code = 'archive_export_render_limit_exceeded' as const;
  readonly statusCode = 413 as const;
  readonly filename: string;
  readonly mimeType: string;
  readonly chatTitle: string;
  readonly format: ChatArchiveExportFormat;
  readonly messageCount: number;
  readonly estimatedCharacters: number;
  readonly maxEstimatedCharacters: number;

  constructor(details: ChatArchiveExportRenderLimitDetails) {
    super(
      `Archive export ${details.filename} is estimated to require ${details.estimatedCharacters} rendered characters and exceeds the safe synchronous rendering limit.`
    );
    this.name = 'ChatArchiveExportRenderLimitError';
    this.filename = details.filename;
    this.mimeType = details.mimeType;
    this.chatTitle = details.chatTitle;
    this.format = details.format;
    this.messageCount = details.messageCount;
    this.estimatedCharacters = details.estimatedCharacters;
    this.maxEstimatedCharacters = details.maxEstimatedCharacters;
  }
}

export function isChatArchiveExportRenderLimitError(error: unknown): error is ChatArchiveExportRenderLimitError {
  return error instanceof ChatArchiveExportRenderLimitError;
}

export interface ChatArchiveExportPartLimitDetails {
  filename: string;
  mimeType: string;
  chatTitle: string;
  format: ChatArchiveExportFormat;
  messageCount: number;
  timelineEntryCount: number;
  partCount: number;
  maxParts: number;
}

export class ChatArchiveExportPartLimitError extends Error {
  readonly code = 'archive_export_part_limit_exceeded' as const;
  readonly statusCode = 413 as const;
  readonly filename: string;
  readonly mimeType: string;
  readonly chatTitle: string;
  readonly format: ChatArchiveExportFormat;
  readonly messageCount: number;
  readonly timelineEntryCount: number;
  readonly partCount: number;
  readonly maxParts: number;

  constructor(details: ChatArchiveExportPartLimitDetails) {
    super(
      `Archive export ${details.filename} requires ${details.partCount} documents and exceeds the ${details.maxParts}-document limit.`
    );
    this.name = 'ChatArchiveExportPartLimitError';
    this.filename = details.filename;
    this.mimeType = details.mimeType;
    this.chatTitle = details.chatTitle;
    this.format = details.format;
    this.messageCount = details.messageCount;
    this.timelineEntryCount = details.timelineEntryCount;
    this.partCount = details.partCount;
    this.maxParts = details.maxParts;
  }
}

export function isChatArchiveExportPartLimitError(error: unknown): error is ChatArchiveExportPartLimitError {
  return error instanceof ChatArchiveExportPartLimitError;
}

/** Owner-console extension; never supplied to public archive exports. */
type OperatorDeliveryTicks = ReadonlyMap<string, { documentId: string; status: DeliveryTick | undefined }>;
export interface OperatorPollCard {
  maximum: number;
  closed: boolean;
  options: ReadonlyMap<string, { name: string; selected: boolean }>;
}
interface OperatorArchiveRowState {
  documentId: string;
  marks: MessageMarks;
  poll?: OperatorPollCard | undefined;
  ownReaction?: string | undefined;
}
export interface OperatorArchiveMessageContext { providerMessageId:string; providerKey?: string | undefined; requestId?: string | undefined; sender?:string | undefined; senderName:string; fromMe:boolean }
export class ChatArchiveExportService {
  constructor(
    private readonly archive: ChatArchiveService,
    private readonly access: ChatArchiveAccessService,
    private readonly pdfRenderer: ChatArchivePdfRenderer = renderPdfWithPuppeteer,
    private readonly groupArchiveUrl?: ((chatId: string, scopeId?: string) => Promise<string | undefined>) | undefined
  ) {}

  /** Render an already authorized, sanitized selection. This path performs no archive
   * selection or identity authorization and cannot broaden the supplied rows. */
  async exportAuthorizedMessages(input: {
    operatorDelivery?: ReadonlyMap<string, DeliveryTick> | undefined;
    operatorRowState?: ReadonlyMap<string, OperatorArchiveRowState> | undefined;
    operatorMessageContexts?: ReadonlyMap<string,OperatorArchiveMessageContext> | undefined;
    chatId: string; chatTitle: string; format: 'html' | 'pdf';
    messages: ChatArchiveSearchResult[]; maxBytes?: number | undefined;
    avatarDataUrls?: Map<string, string> | undefined;
    totalMessageCount?: number | undefined;
    omittedRange?: ChatArchiveExportMessageRange | null | undefined;
    overflowStrategy?: Extract<ChatArchiveExportOverflowStrategy, 'reject' | 'truncate_oldest'> | undefined;
    order?: 'asc' | 'desc' | undefined; presentation?: 'document' | 'embedded' | undefined; locale?: 'en' | 'pt-PT' | undefined;
    mediaBrowser?: boolean | undefined;
    deferredMedia?: boolean | undefined;
    /** False on the operator console. Chatarchive omits it and still offers send. */
    offerStickerSend?: boolean | undefined;
    generatedAt?: Date | undefined;
    viewerIdentityIds?: readonly string[] | undefined;
    embeddedOwnMessageIds?: ReadonlySet<string> | undefined;
    privateViewerPerspective?: boolean | undefined;
    snippet?: ArchiveSnippetPresentation | undefined;
    /** Live view only. Keeps the touched bubble and the current reaction set. */
    liveEventTargets?: boolean | undefined;
    transcriptSince?: Date | undefined;
    transcriptUntil?: Date | undefined;
  }): Promise<ChatArchiveExportDocument> {
    const messages = input.messages.filter(isChatArchiveRowVisible);
    const messageIds = new Map(messages.map(message => [message.waMsgId, message.searchDocumentId]));
    const avatarDataUrls = filterAvatarDataUrlsForMessages(input.avatarDataUrls ?? new Map(), messages);
    const viewerIdentityIds = input.viewerIdentityIds === undefined
      ? undefined
      : new Set(input.viewerIdentityIds);
    const transcriptOptions = {
      viewerIdentityIds,
      embeddedOwnMessageIds: input.presentation === 'embedded' ? input.embeddedOwnMessageIds : undefined,
      ...(input.privateViewerPerspective ? { privateViewerPerspective: true } : {}),
      ...(input.liveEventTargets && input.transcriptSince
        ? {
            liveEventTargets: true,
            since: input.transcriptSince,
            ...(input.transcriptUntil ? { until: input.transcriptUntil } : {})
          }
        : {})
    };
    const transcriptWithoutAvatars = buildChatArchiveTranscript(messages, transcriptOptions).messages;
    const transcript = buildChatArchiveTranscript(messages, { avatarDataUrls, ...transcriptOptions }).messages.map(message => {
      const renderedTargetId = (waMsgId: string) => input.deferredMedia
        ? messageIds.get(waMsgId) ?? waMsgId
        : waMsgId;
      const lineTargetId = message.reactionEvent
        ? renderedTargetId(message.reactionEvent.target.messageId)
        : undefined;
      const lineKey = message.reactionEvent?.personToken && lineTargetId
        ? chatArchiveReactionLineKey(message.reactionEvent.personToken, lineTargetId)
        : undefined;
      return {
        ...message,
        ...(input.deferredMedia ? { id: messageIds.get(message.id) ?? message.id } : {}),
        ...(lineKey && message.reactionEvent ? { reactionEvent: { ...message.reactionEvent, lineKey, lineTargetId } } : {}),
        ...(input.snippet?.matchWaMsgId === message.id ? { archiveSearchMatch: true } : {})
      };
    });
    const totalMessageCount = Math.max(messages.length, input.totalMessageCount ?? messages.length);
    const omittedMessageCount = totalMessageCount - messages.length;
    const overflowStrategy = input.overflowStrategy ?? 'reject';
    const coverage = buildExportCoverage({ totalMessageCount, includedMessages: messages,
      omittedMessageCount, omittedRange: input.omittedRange ?? null, overflowStrategy });
    const deferred = input.format === 'html' && input.presentation === 'embedded' && input.deferredMedia === true;
    const embeddedMedia = deferred ? new Map<string, EmbeddedArchiveMedia>()
      : await this.embeddedMedia(overflowStrategy === 'truncate_oldest' ? [...messages].reverse() : messages,
        { imagesOnly: input.format === 'pdf', maxBytes: 16 * 1024 * 1024,
          preserveMessageOrder: overflowStrategy === 'truncate_oldest' });
    const filename = input.snippet ? `${safeFilename(input.chatTitle)}-archive-snippet.${input.format}` : coverage.completeness === 'partial'
      ? `${safeFilename(input.chatTitle)}-archive-partial.${input.format}`
      : `${safeFilename(input.chatTitle)}-archive.${input.format}`;
    const operatorDelivery = input.format === 'html' && input.presentation === 'embedded' && !input.mediaBrowser
      && input.operatorMessageContexts && input.operatorDelivery
      ? new Map(messages.flatMap(message => {
          const documentId = message.searchDocumentId;
          const context = input.operatorMessageContexts?.get(documentId);
          if (!context?.fromMe) return [];
          const status = input.operatorDelivery?.get(documentId) ?? (context.requestId ? 'sent' : undefined);
          return [[input.deferredMedia ? documentId : message.waMsgId, { documentId, status }] as const];
        }))
      : undefined;
    const prepared: PreparedChatArchiveExport = {
      renderInput: { format: input.format, chatTitle: input.chatTitle, chatId: input.chatId, actorWid: '',
        snippet: input.snippet,
        order: input.order, presentation: input.presentation, locale: input.locale, mediaBrowser: input.mediaBrowser,
        viewerIdentityIds, privateViewerPerspective: input.privateViewerPerspective,
        operatorDelivery,
        operatorRowState: input.format === 'html' && input.presentation === 'embedded' && !input.mediaBrowser
          && input.operatorMessageContexts && input.operatorDelivery && input.operatorRowState ? new Map(messages.flatMap(message => {
            const state = input.operatorRowState?.get(message.searchDocumentId);
            return state ? [[input.deferredMedia ? message.searchDocumentId : message.waMsgId, state] as const] : [];
          })) : undefined,
        operatorMessageContexts: input.operatorMessageContexts, generatedAt: input.generatedAt ?? new Date(), messageCount: messages.length, coverage, messages: transcript, embeddedMedia,
        ...(input.offerStickerSend === false ? { offerStickerSend: false } : {}),
        ...(deferred ? { linkedMediaUrlForId: (id: string) => `archive-deferred:${id}` } : {}) },
      transcriptWithoutAvatars, avatarDataUrls, includedMessages: messages, filename
    };
    return input.maxBytes !== undefined && overflowStrategy === 'truncate_oldest'
      ? this.renderPreparedDocumentWithinMaxBytes(prepared, input.maxBytes)
      : this.renderPreparedDocument({ ...prepared, primaryMessages: messages, maxBytes: input.maxBytes });
  }

  async exportChat(input: ChatArchiveExportInput): Promise<ChatArchiveExportDocument> {
    const truncateOldestToMaxBytes = input.maxBytes !== undefined
      && input.overflowStrategy === 'truncate_oldest';
    const prepared = await this.prepareChatExport(input, {
      enforceWholeDocumentRenderLimit: !truncateOldestToMaxBytes
    });
    const document = truncateOldestToMaxBytes
      ? await this.renderPreparedDocumentWithinMaxBytes(prepared, input.maxBytes!)
      : await this.renderPreparedDocument({
      renderInput: prepared.renderInput,
      transcriptWithoutAvatars: prepared.transcriptWithoutAvatars,
      avatarDataUrls: prepared.avatarDataUrls,
      primaryMessages: prepared.includedMessages,
      filename: prepared.filename,
      maxBytes: input.maxBytes
    });
    const archiveUrl = await this.groupArchiveUrl?.(input.chatId, input.scopeId);
    return archiveUrl ? { ...document, archiveUrl } : document;
  }

  async exportSearchSnippet(input: {
    actorWid: string; chatId: string;
    query: string; snapshotAt: Date; format: 'pdf' | 'html'; locale?: ArchiveLocale | undefined;
  }): Promise<ChatArchiveExportDocument> {
    if (!await this.access.canReadChat(input.actorWid, input.chatId)) {
      throw new Error('You do not have access to that archived chat.');
    }
    const selection = await this.archive.searchSnippetSelection(input);
    if (selection.matchCount !== 1 || !selection.matchDocumentId) {
      throw new Error('A search snippet requires exactly one visible match. Refine the query or export the full conversation.');
    }
    if (selection.coversFullConversation) {
      return this.exportChat({ ...input, query: undefined, fullTranscript: true });
    }
    const rows = await this.archive.getMessageDetails({
      chatId: input.chatId, searchDocumentIds: selection.searchDocumentIds, stateAsOf: input.snapshotAt, snapshotAt: input.snapshotAt
    });
    const byId = new Map(rows.map(row => [row.searchDocumentId, row]));
    const messages = selection.searchDocumentIds.flatMap(id => byId.has(id) ? [byId.get(id)!] : []);
    const match = byId.get(selection.matchDocumentId);
    // Retention/redaction can change between selection and projection. Never render a stale excerpt.
    if (!match || messages.length !== selection.searchDocumentIds.length) {
      throw new Error('The archive changed while preparing the snippet. Search again.');
    }
    const [chat] = await this.archive.listChats({ chatIds: [input.chatId], includeExpired: false });
    const avatarDataUrls = await this.archive.avatarDataUrlsForMessages(messages, {
      maxDataUrlCharacters: MAX_EMBEDDED_AVATAR_DATA_URL_CHARS
    });
    return this.exportAuthorizedMessages({
      chatId: input.chatId, chatTitle: chat?.chatDisplayName || chat?.groupDisplayName || input.chatId,
      format: input.format, locale: input.locale, messages, avatarDataUrls,
      totalMessageCount: selection.totalMessageCount, generatedAt: input.snapshotAt,
      snippet: { query: input.query, matchWaMsgId: match.waMsgId,
        omittedBefore: selection.omittedBefore, omittedAfter: selection.omittedAfter }
    });
  }

  private async renderPreparedDocumentWithinMaxBytes(
    prepared: PreparedChatArchiveExport,
    maxBytes: number
  ): Promise<ChatArchiveExportDocument> {
    const messageCount = prepared.includedMessages.length;
    const renderSuffix = async (includedMessageCount: number): Promise<ChatArchiveExportDocument> => {
      const candidate = preparedNewestSuffix(prepared, includedMessageCount);
      return this.renderPreparedDocument({
        ...candidate,
        maxBytes
      });
    };

    if (messageCount === 0) {
      return renderSuffix(0);
    }

    let largestFittingDocument: ChatArchiveExportDocument;
    try {
      largestFittingDocument = await renderSuffix(messageCount);
      return largestFittingDocument;
    } catch (error) {
      if (!isChatArchiveExportFitLimitError(error) || messageCount === 1) {
        throw error;
      }
    }

    // A byte-limited export must retain the newest message. If that single
    // message cannot be rendered and delivered safely, surface its typed limit
    // failure instead of sending an empty archive shell.
    largestFittingDocument = await renderSuffix(1);

    // Keep an exactly rendered fitting lower bound and a rendered/render-guard
    // failing upper bound. This bounded search terminates deterministically in
    // O(log n) renders and retains only the current best buffer in memory. The
    // returned suffix is therefore always verified against the real byte cap;
    // formats with compression may conservatively omit more than an exhaustive
    // candidate-by-candidate search would.
    let largestFittingCount = 1;
    let smallestFailingCount = messageCount;
    while (smallestFailingCount - largestFittingCount > 1) {
      const candidateCount = largestFittingCount
        + Math.floor((smallestFailingCount - largestFittingCount) / 2);
      try {
        largestFittingDocument = await renderSuffix(candidateCount);
        largestFittingCount = candidateCount;
      } catch (error) {
        if (!isChatArchiveExportFitLimitError(error)) {
          throw error;
        }
        smallestFailingCount = candidateCount;
      }
    }
    return largestFittingDocument;
  }

  async exportChatSet(input: ChatArchiveExportInput): Promise<ChatArchiveExportDocumentSet> {
    // Keep validating the retired option so callers receive the same input error
    // instead of having a typo silently accepted. It no longer causes splitting.
    if ((input.format ?? 'pdf') === 'html' && input.maxTimelineEntriesPerPart !== undefined) {
      normalizedHtmlTimelineEntriesPerPart(input.maxTimelineEntriesPerPart);
    }
    if (input.format !== 'pdf' || input.overflowStrategy !== 'truncate_oldest') {
      return documentSetForSingleDocument(await this.exportChat(input));
    }
    const prepared = await this.prepareChatExport(input, { enforceWholeDocumentRenderLimit: false });
    const { includedMessages: rows, renderInput: view } = prepared;
    const archiveUrl = await this.groupArchiveUrl?.(input.chatId, input.scopeId);
    // Keep every projected timeline entry. Never rebuild a part without its edit/removal context.
    const size = 800;
    const count = Math.max(1, Math.ceil(view.messages.length / size));
    if (count === 1) {
      const document = input.maxBytes !== undefined
        ? await this.renderPreparedDocumentWithinMaxBytes(prepared, input.maxBytes)
        : await this.renderPreparedDocument({ ...prepared, primaryMessages: rows });
      return documentSetForSingleDocument(archiveUrl ? { ...document, archiveUrl } : document);
    }
    const documents: ChatArchiveExportDocument[] = [];
    const filename = (n: number) => prepared.filename.replace(/\.pdf$/i, '-'+n+'-of-'+count+'.pdf');
    const primaryById = new Map(rows.map(row => [row.waMsgId, row]));
    for (let index = 0; index < count; index++) {
      const start = index * size;
      const messages = view.messages.slice(start, start + size);
      const next = view.messages[start + size];
      // A timestamp can span two files. Match projected bubbles by message ID, excluding timeline-only events.
      const primaryMessages = messages.flatMap(entry => {
        const row = entry.kind === 'message' ? primaryById.get(entry.id) : undefined;
        return row ? [row] : [];
      });
      const n = index + 1;
      const part = { partNumber: n, partCount: count, firstMessageAt: messages[0]!.timestamp, lastMessageAt: messages.at(-1)!.timestamp };
      const document = await this.renderPreparedDocument({
        renderInput: { ...view, messages, messageCount: primaryMessages.length, part: { ...part,
          primaryMessageCount: primaryMessages.length, timelineEntryCount: messages.length,
          previousFilename: index ? filename(n-1) : null, nextFilename: next ? filename(n+1) : null } },
        primaryMessages, part, filename: filename(n), maxBytes: input.maxBytes,
        transcriptWithoutAvatars: prepared.transcriptWithoutAvatars.slice(start, start + size),
        avatarDataUrls: filterAvatarDataUrlsForMessages(prepared.avatarDataUrls, primaryMessages)
      });
      documents.push(archiveUrl ? { ...document, archiveUrl } : document);
    }
    return { format: 'pdf', documents, chatTitle: view.chatTitle, coverage: view.coverage,
      messageCount: rows.length, ...archiveMessageStatistics(rows) };
  }

  private async prepareChatExport(
    input: ChatArchiveExportInput,
    options: {
      enforceWholeDocumentRenderLimit: boolean;
    }
  ): Promise<PreparedChatArchiveExport> {
    if (!input.skipAuthorization) {
      const allowed = await this.access.canReadChat(input.actorWid, input.chatId);
      if (!allowed) {
        throw new Error('You do not have access to that archived chat.');
      }
    }

    const format = input.format ?? 'pdf';
    if (input.fullTranscript && input.maxMessages !== undefined) {
      throw new TypeError('A full transcript export cannot also set maxMessages.');
    }
    const maxMessages = input.fullTranscript
      ? Number.MAX_SAFE_INTEGER
      : normalizedExportMaxMessages(input.maxMessages);
    const overflowStrategy = normalizedOverflowStrategy(input.overflowStrategy);
    const [chat] = await this.archive.listChats({ chatIds: [input.chatId], includeExpired: false });
    const chatTitle = chat?.chatDisplayName || chat?.groupDisplayName || input.chatId;
    const completeFilename = `${safeFilename(chatTitle)}-archive.${format}`;
    const primaryListInput = {
      chatId: input.chatId,
      ...(input.snapshotAt ? { snapshotAt: input.snapshotAt } : {}),
      ...(input.query ? { query: input.query } : {}),
      ...(input.since ? { since: input.since } : {}),
      ...(input.until ? { until: input.until } : {}),
      includeExpired: false,
      order: 'asc' as const
    };
    const preflightMetrics = typeof this.archive.measureMessages === 'function'
      ? await this.archive.measureMessages(primaryListInput)
      : typeof this.archive.countMessages === 'function'
        ? {
            messageCount: await this.archive.countMessages(primaryListInput),
            bodyCharacterCount: 0
          }
        : null;
    const preflightMessageCount = preflightMetrics?.messageCount ?? null;
    if (preflightMessageCount !== null
      && preflightMessageCount > maxMessages
      && overflowStrategy === 'reject') {
      throw new ChatArchiveExportMessageLimitError({
        filename: completeFilename,
        mimeType: mimeTypeForFormat(format),
        chatTitle,
        format,
        totalMessageCount: preflightMessageCount,
        maxMessages
      });
    }
    if (
      options.enforceWholeDocumentRenderLimit
      && preflightMetrics
      && preflightMessageCount !== null
      && preflightMessageCount <= maxMessages
    ) {
      assertChatArchiveExportRenderCharacters({
        filename: completeFilename,
        mimeType: mimeTypeForFormat(format),
        chatTitle,
        format,
        messageCount: preflightMessageCount,
        estimatedCharacters: estimateArchiveExportMetricsCharacters(
          format,
          preflightMessageCount,
          preflightMetrics.bodyCharacterCount
        )
      });
    }
    const shouldLoadBoundedPartial = preflightMessageCount !== null
      && preflightMessageCount > maxMessages
      && overflowStrategy !== 'reject';
    let selection: { included: ChatArchiveSearchResult[]; omitted: ChatArchiveSearchResult[] };
    let coverage: ChatArchiveExportCoverage;
    let renderRows: ChatArchiveSearchResult[];
    if (shouldLoadBoundedPartial) {
      const keepOrder = overflowStrategy === 'truncate_oldest' ? 'desc' : 'asc';
      const boundedRows = await this.archive.listMessages({
        ...primaryListInput,
        excludeHidden: true,
        includeTimelineEventTargets: false,
        order: keepOrder,
        limit: maxMessages + 1
      });
      const boundedPrimaryMessages = boundedRows
        .filter(isChatArchiveRowVisible)
        .filter((message) => messageTimestampInWindow(message, input))
        .sort(compareArchiveMessages);
      selection = selectExportMessages(boundedPrimaryMessages, maxMessages, overflowStrategy);
      const loadedAllPrimaryMessages = boundedPrimaryMessages.length >= preflightMessageCount;
      const omittedMessageCount = Math.max(0, preflightMessageCount - selection.included.length);
      let omittedRange = messageRange(selection.omitted);
      if (!loadedAllPrimaryMessages && omittedMessageCount > 0) {
        const oppositeEndpointRows = await this.archive.listMessages({
          ...primaryListInput,
          excludeHidden: true,
          includeTimelineEventTargets: false,
          order: keepOrder === 'desc' ? 'asc' : 'desc',
          limit: 1
        });
        const oppositeEndpoint = oppositeEndpointRows
          .filter(isChatArchiveRowVisible)
          .filter((message) => messageTimestampInWindow(message, input))
          .sort(compareArchiveMessages);
        const omittedBoundaryRange = messageRange(selection.omitted);
        omittedRange = overflowStrategy === 'truncate_oldest'
          ? combineMessageRange(messageRange(oppositeEndpoint), omittedBoundaryRange)
          : combineMessageRange(omittedBoundaryRange, messageRange(oppositeEndpoint));
      }
      coverage = buildExportCoverage({
        totalMessageCount: preflightMessageCount,
        includedMessages: selection.included,
        omittedMessageCount,
        omittedRange,
        overflowStrategy
      });
      // Partial exports contain only selected primary rows. Pulling target-context
      // rows for omitted messages would leak timeline entries outside this coverage.
      renderRows = selection.included;
    } else {
      const messages = await this.archive.listMessages({
        ...primaryListInput,
        excludeHidden: false,
        includeTimelineEventTargets: true
      });
      const visibleMessages = messages.filter(isChatArchiveRowVisible);
      const primaryMessages = visibleMessages
        .filter((message) => messageTimestampInWindow(message, input))
        .sort(compareArchiveMessages);
      const totalMessageCount = primaryMessages.length;
      if (totalMessageCount > maxMessages && overflowStrategy === 'reject') {
        throw new ChatArchiveExportMessageLimitError({
          filename: completeFilename,
          mimeType: mimeTypeForFormat(format),
          chatTitle,
          format,
          totalMessageCount,
          maxMessages
        });
      }
      selection = selectExportMessages(primaryMessages, maxMessages, overflowStrategy);
      coverage = buildExportCoverage({
        totalMessageCount,
        includedMessages: selection.included,
        omittedMessageCount: selection.omitted.length,
        omittedRange: messageRange(selection.omitted),
        overflowStrategy
      });
      renderRows = coverage.completeness === 'partial' ? selection.included : visibleMessages;
    }
    const generatedAt = input.snapshotAt ?? new Date();
    const transcriptOptions = {
      ...(input.since ? { since: input.since } : {}),
      ...(input.until ? { until: input.until } : {}),
      ...(input.viewerIdentityIds === undefined
        ? {}
        : { viewerIdentityIds: new Set(input.viewerIdentityIds) })
    };
    const transcriptWithoutAvatars = buildChatArchiveTranscript(renderRows, transcriptOptions).messages;
    if (options.enforceWholeDocumentRenderLimit) {
      assertChatArchiveExportRenderCharacters({
        filename: coverage.completeness === 'partial'
          ? `${safeFilename(chatTitle)}-archive-partial.${format}`
          : completeFilename,
        mimeType: mimeTypeForFormat(format),
        chatTitle,
        format,
        messageCount: selection.included.length,
        estimatedCharacters: estimateArchiveExportRenderCharacters({
          format,
          messages: transcriptWithoutAvatars,
          embeddedMedia: new Map(),
          avatarDataUrls: new Map()
        })
      });
    }
    const embeddedMediaMaxBytes = normalizedEmbeddedMediaMaxBytes(input.maxEmbeddedMediaBytes);
    const assetPriorityMessages = input.maxBytes !== undefined && overflowStrategy === 'truncate_oldest'
      ? [...selection.included].reverse()
      : selection.included;
    const embeddedMedia = format === 'html' && !input.linkedMediaUrlForId
      ? await this.embeddedMedia(assetPriorityMessages, {
          maxBytes: embeddedMediaMaxBytes,
          preserveMessageOrder: input.maxBytes !== undefined && overflowStrategy === 'truncate_oldest'
        })
      : format === 'pdf'
        ? await this.embeddedMedia(assetPriorityMessages, {
            imagesOnly: true,
            maxBytes: embeddedMediaMaxBytes,
            preserveMessageOrder: input.maxBytes !== undefined && overflowStrategy === 'truncate_oldest'
          })
        : new Map<string, EmbeddedArchiveMedia>();
    const avatarDataUrls = format === 'html' || format === 'pdf'
      ? await this.archive.avatarDataUrlsForMessages?.(
          input.maxBytes !== undefined && overflowStrategy === 'truncate_oldest'
            ? [...renderRows].reverse()
            : renderRows,
          {
            maxDataUrlCharacters: MAX_EMBEDDED_AVATAR_DATA_URL_CHARS,
            ...(input.maxBytes !== undefined && overflowStrategy === 'truncate_oldest'
              ? { prioritizeMessageOrder: true }
              : {})
          }
        ) ?? new Map<string, string>()
      : new Map<string, string>();
    const transcriptMessages = buildChatArchiveTranscript(renderRows, {
      avatarDataUrls,
      ...transcriptOptions
    }).messages;
    const renderInput = {
      order: input.order, locale: input.locale,
      format,
      chatTitle,
      chatId: input.chatId,
      communityTitle: chat?.communityDisplayName ?? undefined,
      actorWid: input.actorWid,
      viewerIdentityIds: transcriptOptions.viewerIdentityIds,
      generatedAt,
      since: input.since,
      until: input.until,
      messageCount: selection.included.length,
      coverage,
      messages: transcriptMessages,
      embeddedMedia,
      linkedMediaUrlForId: format === 'html' ? input.linkedMediaUrlForId : undefined
    };
    const filename = coverage.completeness === 'partial'
      ? `${safeFilename(chatTitle)}-archive-partial.${format}`
      : completeFilename;
    return {
      renderInput,
      transcriptWithoutAvatars,
      avatarDataUrls,
      includedMessages: selection.included,
      filename
    };
  }

  private async renderPreparedDocument(input: {
    renderInput: ArchiveRenderInput;
    transcriptWithoutAvatars: ChatArchiveTranscriptMessage[];
    avatarDataUrls: Map<string, string>;
    primaryMessages: ChatArchiveSearchResult[];
    filename: string;
    maxBytes?: number | undefined;
    part?: ChatArchiveExportDocumentPart | undefined;
  }): Promise<ChatArchiveExportDocument> {
    const { format, chatTitle, coverage } = input.renderInput;
    const estimatedCharacters = estimateArchiveExportRenderCharacters({
      format,
      messages: input.transcriptWithoutAvatars,
      embeddedMedia: input.renderInput.embeddedMedia,
      avatarDataUrls: input.avatarDataUrls
    });
    const renderLimitDetails = {
      filename: input.filename,
      mimeType: mimeTypeForFormat(format),
      chatTitle,
      format,
      messageCount: input.primaryMessages.length,
      estimatedCharacters
    };
    assertChatArchiveExportRenderCharacters(renderLimitDetails);
    let buffer: Buffer;
    try {
      buffer = format === 'pdf'
        ? await this.pdfRenderer(renderPdfHtmlExport(input.renderInput))
        : Buffer.from(renderExport(input.renderInput), 'utf8');
    } catch (error) {
      if (isNativeStringOrBufferLimitError(error)) {
        throw new ChatArchiveExportRenderLimitError({
          ...renderLimitDetails,
          maxEstimatedCharacters: MAX_CHAT_ARCHIVE_EXPORT_ESTIMATED_RENDER_CHARACTERS
        });
      }
      throw error;
    }
    const document: ChatArchiveExportDocument = {
      filename: input.filename,
      mimeType: mimeTypeForFormat(format),
      buffer,
      messageCount: input.primaryMessages.length,
      ...archiveMessageStatistics(input.primaryMessages),
      chatTitle,
      format,
      coverage,
      ...(input.part ? { part: input.part } : {})
    };
    assertChatArchiveExportSize(summaryForDocument(document), input.maxBytes);
    return document;
  }

  async describeChatExport(input: ChatArchiveExportInput): Promise<ChatArchiveExportSummary> {
    const document = await this.exportChat(input);
    return {
      filename: document.filename,
      mimeType: document.mimeType,
      sizeBytes: document.buffer.length,
      messageCount: document.messageCount,
      chatTitle: document.chatTitle,
      format: document.format,
      coverage: document.coverage
    };
  }

  private async embeddedMedia(
    messages: ChatArchiveSearchResult[],
    options: { imagesOnly?: boolean; maxBytes: number; preserveMessageOrder?: boolean }
  ): Promise<Map<string, EmbeddedArchiveMedia>> {
    const mediaById = new Map(messages
      .flatMap((message) => mediaForMessage(message))
      .filter((media) => media.hasBinary && (
        !options.imagesOnly
        || (isSafeInlineArchiveMediaMimeType(media.mimeType) && normalizedArchiveMediaMimeType(media.mimeType).startsWith('image/'))
      ))
      .map((media) => [media.id, media] as const));
    const media = options.preserveMessageOrder
      ? [...mediaById.values()]
      : [...mediaById.values()].sort((left, right) =>
          embeddedMediaPriority(left) - embeddedMediaPriority(right)
        );
    const embedded = new Map<string, EmbeddedArchiveMedia>();
    let embeddedBytes = 0;
    let previewPixels = 0;
    for (const entry of media) {
      const remainingBytes = options.maxBytes - embeddedBytes;
      if (remainingBytes <= 0 || (options.imagesOnly && previewPixels >= PDF_PREVIEW_MAX_TOTAL_PIXELS)) break;
      if (entry.sizeBytes === null || entry.sizeBytes === undefined || entry.sizeBytes > remainingBytes) {
        continue;
      }
      const download = await this.archive.getMediaDownload(entry.id).catch(() => null);
      if (!download) {
        continue;
      }
      if (download.buffer.length > remainingBytes) {
        continue;
      }
      embeddedBytes += download.buffer.length;
      let bytes = download.buffer;
      let mimeType = download.media.mimeType || 'application/octet-stream';
      if (options.imagesOnly) {
        // CSS would shrink the image on the page, but Chromium still decodes
        // its original dimensions. Bound the decoded pixels before rendering.
        const preview = await sharp(bytes, { limitInputPixels: PDF_PREVIEW_MAX_INPUT_PIXELS })
          .rotate()
          .resize(PDF_PREVIEW_EDGE_PIXELS, PDF_PREVIEW_EDGE_PIXELS, { fit: 'inside', withoutEnlargement: true })
          .webp({ quality: 80 })
          .toBuffer({ resolveWithObject: true })
          .catch(() => undefined);
        if (!preview) continue;
        const pixels = preview.info.width * preview.info.height;
        if (previewPixels + pixels > PDF_PREVIEW_MAX_TOTAL_PIXELS) continue;
        previewPixels += pixels;
        bytes = preview.data;
        mimeType = 'image/webp';
      }
      embedded.set(entry.id, {
        filename: download.media.filename ?? undefined,
        mimeType,
        dataUrl: dataUrl(mimeType, bytes)
      });
    }
    return embedded;
  }
}

function documentSetForSingleDocument(document: ChatArchiveExportDocument): ChatArchiveExportDocumentSet {
  return {
    format: document.format,
    documents: [document],
    messageCount: document.messageCount,
    ...(document.messageTypeCounts ? { messageTypeCounts: document.messageTypeCounts } : {}),
    ...(document.placeholderMessageTypeCounts
      ? { placeholderMessageTypeCounts: document.placeholderMessageTypeCounts }
      : {}),
    chatTitle: document.chatTitle,
    ...(document.coverage ? { coverage: document.coverage } : {})
  };
}

function normalizedHtmlTimelineEntriesPerPart(value: number | undefined): number {
  const candidate = value ?? DEFAULT_CHAT_ARCHIVE_HTML_TIMELINE_ENTRIES_PER_PART;
  if (
    !Number.isSafeInteger(candidate)
    || candidate <= 0
    || candidate > MAX_CHAT_ARCHIVE_HTML_TIMELINE_ENTRIES_PER_PART
  ) {
    throw new RangeError(
      `Archive HTML entries per part must be a positive safe integer no greater than ${MAX_CHAT_ARCHIVE_HTML_TIMELINE_ENTRIES_PER_PART}.`
    );
  }
  return candidate;
}

/** @deprecated HTML archive sets no longer aggregate multiple document buffers. */
export function assertChatArchiveHtmlSetBufferSize(summary: ChatArchiveExportSummary): void {
  assertChatArchiveExportSize(summary, MAX_CHAT_ARCHIVE_HTML_SET_BUFFER_BYTES);
}

function normalizedEmbeddedMediaMaxBytes(value: number | undefined): number {
  const candidate = value ?? DEFAULT_EMBEDDED_MEDIA_MAX_BYTES;
  if (!Number.isSafeInteger(candidate) || candidate < 0) {
    throw new RangeError('Archive embedded-media maximum size must be a non-negative safe integer.');
  }
  return candidate;
}

function normalizedExportMaxMessages(value: number | undefined): number {
  const candidate = value ?? DEFAULT_CHAT_ARCHIVE_EXPORT_MAX_MESSAGES;
  if (!Number.isSafeInteger(candidate) || candidate <= 0 || candidate > MAX_CHAT_ARCHIVE_EXPORT_MESSAGES) {
    throw new RangeError(
      `Archive export maximum messages must be a positive safe integer no greater than ${MAX_CHAT_ARCHIVE_EXPORT_MESSAGES}.`
    );
  }
  return candidate;
}

function normalizedOverflowStrategy(
  value: ChatArchiveExportOverflowStrategy | undefined
): ChatArchiveExportOverflowStrategy {
  const candidate = value ?? 'reject';
  if (candidate !== 'reject' && candidate !== 'truncate_oldest' && candidate !== 'truncate_newest') {
    throw new RangeError('Archive export overflow strategy must be reject, truncate_oldest, or truncate_newest.');
  }
  return candidate;
}

function compareArchiveMessages(left: ChatArchiveSearchResult, right: ChatArchiveSearchResult): number {
  return left.timestamp.getTime() - right.timestamp.getTime()
    || left.searchDocumentId.localeCompare(right.searchDocumentId);
}

function messageTimestampInWindow(
  message: ChatArchiveSearchResult,
  window: Pick<ChatArchiveExportInput, 'since' | 'until'>
): boolean {
  return (!window.since || message.timestamp >= window.since)
    && (!window.until || message.timestamp < window.until);
}

function selectExportMessages(
  messages: ChatArchiveSearchResult[],
  maxMessages: number,
  overflowStrategy: ChatArchiveExportOverflowStrategy
): { included: ChatArchiveSearchResult[]; omitted: ChatArchiveSearchResult[] } {
  if (messages.length <= maxMessages) {
    return { included: messages, omitted: [] };
  }
  if (overflowStrategy === 'truncate_oldest') {
    const splitAt = messages.length - maxMessages;
    return {
      included: messages.slice(splitAt),
      omitted: messages.slice(0, splitAt)
    };
  }
  if (overflowStrategy === 'truncate_newest') {
    return {
      included: messages.slice(0, maxMessages),
      omitted: messages.slice(maxMessages)
    };
  }
  // Callers reject before selecting. Keep this defensive branch to make the
  // no-silent-truncation invariant survive future call-site changes.
  throw new RangeError('A partial archive export requires an explicit truncation strategy.');
}

function buildExportCoverage(input: {
  totalMessageCount: number;
  includedMessages: ChatArchiveSearchResult[];
  omittedMessageCount: number;
  omittedRange: ChatArchiveExportMessageRange | null;
  overflowStrategy: ChatArchiveExportOverflowStrategy;
}): ChatArchiveExportCoverage {
  const partial = input.omittedMessageCount > 0;
  return {
    completeness: partial ? 'partial' : 'complete',
    totalMessageCount: input.totalMessageCount,
    includedMessageCount: input.includedMessages.length,
    omittedMessageCount: input.omittedMessageCount,
    includedRange: messageRange(input.includedMessages),
    omittedRange: input.omittedRange,
    overflowStrategy: partial && input.overflowStrategy !== 'reject' ? input.overflowStrategy : null
  };
}

function messageRange(messages: ChatArchiveSearchResult[]): ChatArchiveExportMessageRange | null {
  const first = messages[0];
  const last = messages.at(-1);
  return first && last
    ? { firstMessageAt: first.timestamp, lastMessageAt: last.timestamp }
    : null;
}

function combineMessageRange(
  firstRange: ChatArchiveExportMessageRange | null,
  lastRange: ChatArchiveExportMessageRange | null
): ChatArchiveExportMessageRange | null {
  if (!firstRange) return lastRange;
  if (!lastRange) return firstRange;
  return {
    firstMessageAt: firstRange.firstMessageAt,
    lastMessageAt: lastRange.lastMessageAt
  };
}

export function assertChatArchiveExportRenderCharacters(
  details: Omit<ChatArchiveExportRenderLimitDetails, 'maxEstimatedCharacters'> & {
    maxEstimatedCharacters?: number | undefined;
  }
): void {
  const maxEstimatedCharacters = details.maxEstimatedCharacters
    ?? MAX_CHAT_ARCHIVE_EXPORT_ESTIMATED_RENDER_CHARACTERS;
  if (!Number.isSafeInteger(maxEstimatedCharacters) || maxEstimatedCharacters < 0) {
    throw new RangeError('Archive export estimated-render maximum must be a non-negative safe integer.');
  }
  if (details.estimatedCharacters <= maxEstimatedCharacters) {
    return;
  }
  throw new ChatArchiveExportRenderLimitError({ ...details, maxEstimatedCharacters });
}

function estimateArchiveExportRenderCharacters(input: {
  format: ChatArchiveExportFormat;
  messages: ChatArchiveTranscriptMessage[];
  embeddedMedia: Map<string, EmbeddedArchiveMedia>;
  avatarDataUrls: Map<string, string>;
}): number {
  const formatMultiplier = input.format === 'txt' ? 2 : input.format === 'json' ? 6 : 8;
  const structuralCharacters = ESTIMATED_ARCHIVE_DOCUMENT_STRUCTURAL_CHARACTERS
    + input.messages.length * 2_048;
  const messageCharacters = estimateValueCharacters(input.messages)
    * formatMultiplier;
  const assetCharacters = [
    ...[...input.embeddedMedia.values()].map((entry) => entry.dataUrl.length),
    ...[...input.avatarDataUrls.values()].map((value) => value.length)
  ].reduce((sum, length) => sum + length, 0);
  return Math.min(
    Number.MAX_SAFE_INTEGER,
    structuralCharacters + messageCharacters + Math.ceil(assetCharacters * 1.25)
  );
}

function estimateArchiveExportMetricsCharacters(
  format: ChatArchiveExportFormat,
  messageCount: number,
  bodyCharacterCount: number
): number {
  const formatMultiplier = format === 'txt' ? 2 : format === 'json' ? 6 : 8;
  return Math.min(
    Number.MAX_SAFE_INTEGER,
    ESTIMATED_ARCHIVE_DOCUMENT_STRUCTURAL_CHARACTERS
      + messageCount * 2_048
      + bodyCharacterCount * formatMultiplier
  );
}

function estimateValueCharacters(value: unknown): number {
  const pending: unknown[] = [value];
  const seen = new Set<object>();
  let characters = 0;
  while (pending.length > 0 && characters <= MAX_CHAT_ARCHIVE_EXPORT_ESTIMATED_RENDER_CHARACTERS) {
    const entry = pending.pop();
    if (typeof entry === 'string') {
      characters += entry.length;
      continue;
    }
    if (entry === null || entry === undefined || typeof entry === 'boolean' || typeof entry === 'number') {
      characters += 16;
      continue;
    }
    if (entry instanceof Date) {
      characters += 32;
      continue;
    }
    if (typeof entry !== 'object' || seen.has(entry)) {
      continue;
    }
    seen.add(entry);
    if (Array.isArray(entry)) {
      characters += entry.length * 2;
      for (const nested of entry) {
        pending.push(nested);
      }
      continue;
    }
    const entries = Object.entries(entry);
    characters += entries.reduce((sum, [key]) => sum + key.length + 4, 0);
    for (const [, nested] of entries) {
      pending.push(nested);
    }
  }
  return characters;
}

function isNativeStringOrBufferLimitError(error: unknown): boolean {
  return error instanceof RangeError
    && /invalid string length|invalid typed array length|array buffer allocation failed|cannot create a string longer/i
      .test(error.message);
}

function embeddedMediaPriority(media: ChatArchiveMediaSummary): number {
  const mimeType = normalizedArchiveMediaMimeType(media.mimeType);
  if (!isSafeInlineArchiveMediaMimeType(mimeType)) return 2;
  if (mimeType.startsWith('image/')) return 0;
  if (mimeType.startsWith('audio/')) return 1;
  return 3;
}

export function assertChatArchiveExportSize(
  summary: ChatArchiveExportSummary,
  maxBytes: number | undefined
): void {
  if (maxBytes === undefined) {
    return;
  }
  if (!Number.isSafeInteger(maxBytes) || maxBytes < 0) {
    throw new RangeError('Archive export maximum size must be a non-negative safe integer.');
  }
  if (summary.sizeBytes <= maxBytes) {
    return;
  }
  throw new ChatArchiveExportTooLargeError({ ...summary, maxBytes });
}

function summaryForDocument(document: ChatArchiveExportDocument): ChatArchiveExportSummary {
  return {
    filename: document.filename,
    mimeType: document.mimeType,
    sizeBytes: document.buffer.length,
    messageCount: document.messageCount,
    chatTitle: document.chatTitle,
    format: document.format,
    coverage: document.coverage
  };
}

function archiveMessageStatistics(messages: ChatArchiveSearchResult[]) {
  const messageTypeCounts: Record<string, number> = Object.create(null);
  const placeholderMessageTypeCounts: Record<string, number> = Object.create(null);
  let oldestSendableMessageAt: Date | null = null;
  for (const message of messages) {
    const type = message.messageType.trim() || 'unknown';
    messageTypeCounts[type] = (messageTypeCounts[type] ?? 0) + 1;
    if (message.archiveDisposition === 'technical_hidden' || message.archiveDisposition === 'unsupported_diagnostic') {
      placeholderMessageTypeCounts[type] = (placeholderMessageTypeCounts[type] ?? 0) + 1;
    } else if ((!oldestSendableMessageAt || message.timestamp < oldestSendableMessageAt) && !isGroupHistorySystemMessageType(type)) {
      oldestSendableMessageAt = message.timestamp;
    }
  }
  return { messageTypeCounts, placeholderMessageTypeCounts, oldestSendableMessageAt };
}

interface PreparedChatArchiveExport {
  renderInput: ArchiveRenderInput;
  transcriptWithoutAvatars: ChatArchiveTranscriptMessage[];
  avatarDataUrls: Map<string, string>;
  includedMessages: ChatArchiveSearchResult[];
  filename: string;
}

function preparedNewestSuffix(
  prepared: PreparedChatArchiveExport,
  includedMessageCount: number
): {
  renderInput: ArchiveRenderInput;
  transcriptWithoutAvatars: ChatArchiveTranscriptMessage[];
  avatarDataUrls: Map<string, string>;
  primaryMessages: ChatArchiveSearchResult[];
  filename: string;
} {
  if (
    !Number.isSafeInteger(includedMessageCount)
    || includedMessageCount < 0
    || includedMessageCount > prepared.includedMessages.length
  ) {
    throw new RangeError('Archive export suffix size is outside the prepared message range.');
  }
  const splitAt = prepared.includedMessages.length - includedMessageCount;
  const removedMessages = prepared.includedMessages.slice(0, splitAt);
  const primaryMessages = prepared.includedMessages.slice(splitAt);
  const originalCoverage = prepared.renderInput.coverage;
  const omittedMessageCount = originalCoverage.totalMessageCount - primaryMessages.length;
  const coverage = buildExportCoverage({
    totalMessageCount: originalCoverage.totalMessageCount,
    includedMessages: primaryMessages,
    omittedMessageCount,
    omittedRange: combineMessageRange(originalCoverage.omittedRange, messageRange(removedMessages)),
    overflowStrategy: 'truncate_oldest'
  });
  const transcriptOptions = {
    ...(prepared.renderInput.since ? { since: prepared.renderInput.since } : {}),
    ...(prepared.renderInput.until ? { until: prepared.renderInput.until } : {}),
    ...(prepared.renderInput.viewerIdentityIds === undefined
      ? {}
      : { viewerIdentityIds: prepared.renderInput.viewerIdentityIds }),
    ...(prepared.renderInput.privateViewerPerspective ? { privateViewerPerspective: true } : {})
  };
  const avatarDataUrls = filterAvatarDataUrlsForMessages(prepared.avatarDataUrls, primaryMessages);
  const transcriptWithoutAvatars = buildChatArchiveTranscript(primaryMessages, transcriptOptions).messages;
  const messages = buildChatArchiveTranscript(primaryMessages, {
    avatarDataUrls,
    ...transcriptOptions
  }).messages;
  const retainedMediaIds = new Set(primaryMessages
    .flatMap((message) => mediaForMessage(message))
    .map((media) => media.id));
  const embeddedMedia = new Map([...prepared.renderInput.embeddedMedia]
    .filter(([mediaId]) => retainedMediaIds.has(mediaId)));
  return {
    renderInput: {
      ...prepared.renderInput,
      messageCount: primaryMessages.length,
      coverage,
      messages,
      embeddedMedia
    },
    transcriptWithoutAvatars,
    avatarDataUrls,
    primaryMessages,
    filename: coverage.completeness === 'partial'
      ? `${safeFilename(prepared.renderInput.chatTitle)}-archive-partial.${prepared.renderInput.format}`
      : `${safeFilename(prepared.renderInput.chatTitle)}-archive.${prepared.renderInput.format}`
  };
}

function filterAvatarDataUrlsForMessages(
  avatarDataUrls: ReadonlyMap<string, string>,
  messages: ChatArchiveSearchResult[]
): Map<string, string> {
  const retainedIdentityIds = new Set(messages.flatMap((message) => [
    message.authorIdentity?.identityId,
    message.replyTo?.authorIdentity?.identityId,
    ...message.mentions.map((mention) => mention.identity?.identityId),
    ...message.reactions.map((reaction) => reaction.reactorIdentity?.identityId),
    ...(message.objectStateEvents ?? []).map((event) => event.actorIdentity?.identityId)
  ].filter((identityId): identityId is string => Boolean(identityId))));
  return new Map([...avatarDataUrls]
    .filter(([identityId]) => retainedIdentityIds.has(identityId)));
}

function isChatArchiveExportFitLimitError(error: unknown): boolean {
  return isChatArchiveExportTooLargeError(error)
    || isChatArchiveExportRenderLimitError(error);
}

interface ArchiveRenderPart extends ChatArchiveExportDocumentPart {
  primaryMessageCount: number;
  timelineEntryCount: number;
  previousFilename: string | null;
  nextFilename: string | null;
}

interface ArchiveRenderInput {
  operatorDelivery?: OperatorDeliveryTicks | undefined;
  operatorRowState?: ReadonlyMap<string, OperatorArchiveRowState> | undefined;
  operatorMessageContexts?: ReadonlyMap<string,OperatorArchiveMessageContext> | undefined;
  snippet?: ArchiveSnippetPresentation | undefined;
  order?: 'asc' | 'desc' | undefined;
  presentation?: 'document' | 'embedded' | undefined;
  locale?: 'en' | 'pt-PT' | undefined;
  mediaBrowser?: boolean | undefined;
  format: ChatArchiveExportFormat;
  chatTitle: string;
  chatId: string;
  communityTitle?: string | undefined;
  actorWid: string;
  viewerIdentityIds?: ReadonlySet<string> | undefined;
  privateViewerPerspective?: boolean | undefined;
  generatedAt: Date;
  since?: Date | undefined;
  until?: Date | undefined;
  messageCount: number;
  coverage: ChatArchiveExportCoverage;
  messages: ChatArchiveTranscriptMessage[];
  embeddedMedia: Map<string, EmbeddedArchiveMedia>;
  linkedMediaUrlForId?: ((mediaId: string) => string) | undefined;
  offerStickerSend?: boolean | undefined;
  part?: ArchiveRenderPart | undefined;
}

interface ArchiveSnippetPresentation {
  query: string;
  matchWaMsgId: string;
  omittedBefore: boolean;
  omittedAfter: boolean;
}

function renderArchiveCoverage(input: ArchiveRenderInput): string {
  if (input.part && input.format === 'pdf') {
    const label = input.locale === 'pt-PT' ? 'Parte' : 'Part';
    return '<div>' + label + ' ' + input.part.partNumber + '/' + input.part.partCount + '</div>';
  }
  if (!input.snippet) {
    if (input.format === 'pdf' && input.coverage.completeness === 'complete') {
      return `<div>${input.locale === 'pt-PT' ? 'Conversa completa' : 'Complete conversation'} · ${input.coverage.includedMessageCount} ${input.locale === 'pt-PT' ? 'mensagens' : 'messages'}</div>
        <div>${escapeHtml(messageRangeText(input.coverage.includedRange, input.locale))}</div>`;
    }
    return renderHtmlCoverage(input.coverage, input.locale);
  }
  const pt = input.locale === 'pt-PT';
  return `<div class="coverage-partial"><strong>${pt ? 'Excerto da pesquisa' : 'Search snippet'}</strong>
    <div>${pt ? 'Pesquisa' : 'Query'}: ${escapeHtml(input.snippet.query)}</div>
    <div>${pt ? 'Uma ocorrência, com até 15 mensagens de contexto antes e depois.' : 'One match, with up to 15 context messages before and after.'}</div>
    <div>${input.coverage.includedMessageCount} / ${input.coverage.totalMessageCount} ${pt ? 'mensagens incluídas' : 'messages included'}</div>
    <div>${escapeHtml(messageRangeText(input.coverage.includedRange, input.locale))}</div>
  </div>`;
}

function renderSnippetGap(input: ArchiveRenderInput, edge: 'before' | 'after'): string {
  if (!input.snippet?.[edge === 'before' ? 'omittedBefore' : 'omittedAfter']) return '';
  const pt = input.locale === 'pt-PT';
  const label = edge === 'before'
    ? pt ? 'Mensagens anteriores omitidas' : 'Earlier messages omitted'
    : pt ? 'Mensagens posteriores omitidas' : 'Later messages omitted';
  return `<div class="day snippet-gap">… ${label} …</div>`;
}

function renderSearchMatch(message: ChatArchiveTranscriptMessage, locale?: ArchiveLocale): string {
  return message.archiveSearchMatch
    ? `<strong class="search-match">${locale === 'pt-PT' ? 'Ocorrência da pesquisa' : 'Search match'}</strong>` : '';
}

function renderExport(input: ArchiveRenderInput): string {
  if (input.format === 'json') {
    return JSON.stringify({
      chatTitle: input.chatTitle,
      chatId: input.chatId,
      communityTitle: input.communityTitle ?? null,
      exportedBy: input.actorWid,
      generatedAt: input.generatedAt.toISOString(),
      since: input.since?.toISOString() ?? null,
      until: input.until?.toISOString() ?? null,
      messageCount: input.messageCount,
      timelineEntryCount: input.messages.length,
      coverage: serializedExportCoverage(input.coverage),
      messages: input.messages
    }, null, 2);
  }
  if (input.format === 'txt') {
    return renderTextExport(input);
  }
  return renderHtmlExport(input);
}

function serializedExportCoverage(coverage: ChatArchiveExportCoverage): Record<string, unknown> {
  return {
    completeness: coverage.completeness,
    totalMessageCount: coverage.totalMessageCount,
    includedMessageCount: coverage.includedMessageCount,
    omittedMessageCount: coverage.omittedMessageCount,
    includedRange: serializedMessageRange(coverage.includedRange),
    omittedRange: serializedMessageRange(coverage.omittedRange),
    overflowStrategy: coverage.overflowStrategy
  };
}

function serializedMessageRange(range: ChatArchiveExportMessageRange | null): Record<string, string> | null {
  return range
    ? {
        firstMessageAt: range.firstMessageAt.toISOString(),
        lastMessageAt: range.lastMessageAt.toISOString()
      }
    : null;
}

type ArchiveLocale = 'en' | 'pt-PT';
const archiveDateFormatters = new Map<string, Intl.DateTimeFormat>();
// Use the archive's UTC day boundaries consistently in every presentation.
function archiveDate(date: Date, locale?: ArchiveLocale, dayOnly = false): string {
  const key = `${locale ?? 'en'}:${dayOnly}`;
  let formatter = archiveDateFormatters.get(key);
  if (!formatter) {
    formatter = new Intl.DateTimeFormat(locale === 'pt-PT' ? 'pt-PT' : 'en-GB', {
      timeZone: 'UTC', day: 'numeric', month: 'short', year: 'numeric',
      ...(!dayOnly ? { hour: '2-digit', minute: '2-digit', hourCycle: 'h23' as const } : {})
    });
    archiveDateFormatters.set(key, formatter);
  }
  return formatter.format(date) + (dayOnly ? '' : ' UTC');
}

function archiveTime(date: Date, locale?: ArchiveLocale): string {
  return `<time datetime="${escapeHtml(date.toISOString())}">${escapeHtml(archiveDate(date, locale))}</time>`;
}

function archiveClock(date: Date): string {
  const hours = String(date.getUTCHours()).padStart(2, '0');
  const minutes = String(date.getUTCMinutes()).padStart(2, '0');
  return `<time class="sticker-pack-time" datetime="${escapeHtml(date.toISOString())}">${hours}:${minutes}</time>`;
}

function renderTextCoverage(coverage: ChatArchiveExportCoverage, locale?: ArchiveLocale): string[] {
  return [
    `Completeness: ${coverage.completeness === 'complete' ? 'Complete' : 'Partial archive'}`,
    `Messages: ${coverage.includedMessageCount}`,
    `Included messages: ${coverage.includedMessageCount} of ${coverage.totalMessageCount}`,
    `Omitted messages: ${coverage.omittedMessageCount}`,
    `Included range: ${messageRangeText(coverage.includedRange, locale)}`,
    `Omitted range: ${messageRangeText(coverage.omittedRange, locale)}`,
    ...(coverage.overflowStrategy
      ? [`Overflow handling: ${overflowStrategyText(coverage.overflowStrategy)}`]
      : [])
  ];
}

function renderHtmlCoverage(coverage: ChatArchiveExportCoverage, locale?: ArchiveLocale): string {
  const lines = [
    `<div>Completeness: ${coverage.completeness === 'complete' ? 'Complete' : 'Partial archive'}</div>`,
    `<div>Messages: ${coverage.includedMessageCount}</div>`,
    `<div>Included messages: ${coverage.includedMessageCount} of ${coverage.totalMessageCount}</div>`,
    `<div>Omitted messages: ${coverage.omittedMessageCount}</div>`,
    `<div>Included range: ${escapeHtml(messageRangeText(coverage.includedRange, locale))}</div>`,
    `<div>Omitted range: ${escapeHtml(messageRangeText(coverage.omittedRange, locale))}</div>`,
    ...(coverage.overflowStrategy
      ? [`<div>Overflow handling: ${escapeHtml(overflowStrategyText(coverage.overflowStrategy))}</div>`]
      : [])
  ];
  return coverage.completeness === 'partial'
    ? `<div class="coverage-partial">${lines.join('')}</div>`
    : lines.join('');
}

function renderHtmlPartMetadata(part: ArchiveRenderPart | undefined, locale?: ArchiveLocale): string {
  if (!part) {
    return '';
  }
  const range = part.firstMessageAt && part.lastMessageAt
    ? `${archiveDate(part.firstMessageAt, locale)} – ${archiveDate(part.lastMessageAt, locale)}`
    : 'No timeline entries';
  const previous = part.previousFilename
    ? `<a href="./${escapeHtml(part.previousFilename)}" rel="noreferrer">Previous: ${escapeHtml(part.previousFilename)}</a>`
    : '<span>First part</span>';
  const next = part.nextFilename
    ? `<a href="./${escapeHtml(part.nextFilename)}" rel="noreferrer">Next: ${escapeHtml(part.nextFilename)}</a>`
    : '<span>Last part</span>';
  return `<section class="part-meta" aria-label="Archive part information">
    <div><strong>Part ${part.partNumber} of ${part.partCount}</strong></div>
    <div>Primary archived messages in this part: ${part.primaryMessageCount}</div>
    <div>Timeline entries in this part: ${part.timelineEntryCount}</div>
    <div>Part range: ${escapeHtml(range)}</div>
    <nav class="part-navigation" aria-label="Archive part navigation">${previous}${next}</nav>
  </section>`;
}

function messageRangeText(range: ChatArchiveExportMessageRange | null, locale?: ArchiveLocale): string {
  return range
    ? `${archiveDate(range.firstMessageAt, locale)} – ${archiveDate(range.lastMessageAt, locale)}`
    : 'None';
}

function overflowStrategyText(
  strategy: Exclude<ChatArchiveExportOverflowStrategy, 'reject'>
): string {
  return strategy === 'truncate_oldest'
    ? 'Oldest messages omitted; newest messages included'
    : 'Newest messages omitted; oldest messages included';
}

function renderTextExport(input: ArchiveRenderInput): string {
  const coverageLines = renderTextCoverage(input.coverage, input.locale);
  const header = [
    input.chatTitle,
    `Chat ID: ${input.chatId}`,
    ...(input.communityTitle ? [`Community: ${input.communityTitle}`] : []),
    `Exported by: ${input.actorWid}`,
    `Generated at: ${archiveDate(input.generatedAt, input.locale)}`,
    ...(input.since ? [`Since: ${archiveDate(input.since, input.locale)}`] : []),
    ...(input.until ? [`Until: ${archiveDate(input.until, input.locale)}`] : []),
    ...coverageLines,
    ...(input.messages.length !== input.messageCount ? [`Timeline entries: ${input.messages.length}`] : [])
  ];
  const body = input.messages.map((message) => {
    if (message.reactionEvent) {
      const target = message.reactionEvent.target;
      const targetText = target.text || (target.hasMedia ? `Attachment · ${target.typeLabel}` : target.typeLabel);
      return `[${archiveDate(message.timestamp, input.locale)}] *${message.reactionEvent.reactor.name} reacted to:*\n`
        + `  > ${target.author.name}: ${targetText}\n`
        + `  ${message.reactionEvent.emoji}`;
    }
    if (message.objectStateEvent) {
      const event = message.objectStateEvent;
      const targetText = event.target.text || (event.target.hasMedia ? `Attachment · ${event.target.typeLabel}` : event.target.typeLabel);
      const targetObject = event.target.objectView
        ? renderObjectViewValueText(event.target.objectView).replaceAll('\n  ', '\n  > ')
        : '';
      const destinationLabel = objectStateEventDestinationLabel(message);
      const destination = destinationLabel ? `  ${destinationLabel}\n` : '';
      const value = objectStateEventValue(message);
      return `[${archiveDate(message.timestamp, input.locale)}] *${event.actor.name} ${objectStateEventAction(message)}:*\n`
        + `  > ${event.target.author.name}: ${targetText}${targetObject}\n`
        + destination
        + (value ? `  ${value}` : '');
    }
    const reply = message.reply
      ? `\n  Reply to ${message.reply.author?.name ?? 'message'}: ${replyText(message.reply)}`
      : '';
    const media = message.media.map((entry) => `\n  Attachment: ${mediaDisplayName(entry)}`).join('');
    const reactions = message.reactions.map((reaction) =>
      `\n  ${reaction.emoji} ${reaction.reactors.map((reactor) => reactor.name).join(', ')}`
    ).join('');
    const text = message.text || (!message.media.length && !message.objectView ? message.typeLabel : '');
    const native=message.nativeContent;
    const formText=native?.kind==='form-offer'?[native.prompt.title,native.prompt.body,...native.prompt.fields.map(f=>f.label+' — '+f.choices.map(c=>c.title).join(', ')),native.prompt.footer].filter(Boolean).join('\n')
      :native?.kind==='form-response'?formAnswerRows(native).map(row=>row.label+' — '+row.value).join('\n'):undefined;
    const object = formText===undefined ? renderObjectViewText(message) : '';
    const forwarded = forwardedLabel(message, input.locale);
    const preview = message.archiveContent?.linkPreview;
    const link = preview ? '\n  ' + [preview.title, preview.description, preview.url].filter(Boolean).join(' · ') : '';
    return `[${archiveDate(message.timestamp, input.locale)}] ${message.author.name}: ${forwarded ? forwarded + '\n  ' : ''}${formText??text}${link}${object}${reply}${media}${reactions}`;
  });
  return `${header.join('\n')}\n\n${body.join('\n')}`;
}

function renderHtmlExport(input: ArchiveRenderInput): string {
  // Grid and timeline share one URL per asset, including caller-signed URLs.
  const mediaUrls = new Map<string, string>();
  const sourceUrl = input.linkedMediaUrlForId;
  if (sourceUrl) input = { ...input, linkedMediaUrlForId: id => {
    if (!mediaUrls.has(id)) mediaUrls.set(id, sourceUrl(id));
    return mediaUrls.get(id)!;
  } };
  const timelineIndex = new Map(input.messages.map((message, index) => [message, index] as const));
  const chronologicalMessages = [...input.messages].sort((left, right) =>
    left.timestamp.getTime() - right.timestamp.getTime()
    || (timelineIndex.get(left) ?? 0) - (timelineIndex.get(right) ?? 0)
  );
  const text = archiveCopy[input.locale === 'pt-PT' ? 'pt' : 'en'];
  const embedded = input.presentation === 'embedded';
  const orderedMessages = input.order === 'asc' ? chronologicalMessages : [...chronologicalMessages].reverse();
  const messagePages = embedded ? [orderedMessages] : htmlMessagePages(orderedMessages);
  const paginatedMessages = messagePages.length > 1;
  const media = collectMediaItems(input.messages);
  const avatarAssets = collectAvatarAssets(input.messages);
  const messagePage = new Map(messagePages.flatMap((messages, pageIndex) =>
    messages.map((message) => [message, pageIndex + 1] as const)
  ));
  const contentSecurityPolicy = chatArchiveHtmlContentSecurityPolicy({
    mediaBlobs: embedded, additionalScriptHash: input.operatorDelivery ? ARCHIVE_DELIVERY_FRAME_HASH : undefined
  });
  return `<!doctype html>
<html lang="${input.locale ?? 'en'}" data-archive-embedded="${embedded}" data-archive-media-browser="${input.mediaBrowser === true}" data-archive-show-messages="${text.showMessages}" data-archive-page-label="${text.page}" data-archive-return-page="${text.returnPage}" data-archive-preview-unavailable="${text.previewUnavailable}" data-archive-initial-order="${input.order ?? 'desc'}">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy}">
  <meta name="referrer" content="no-referrer">
  <title>${escapeHtml(input.chatTitle)} archive${input.part ? ` · Part ${input.part.partNumber} of ${input.part.partCount}` : ''}</title>
  <style>
    :root { color-scheme: dark; --app: #0d1512; --chat: #101b17; --incoming: #16231e; --outgoing: #254336; --text: #e7f0eb; --muted: #a1b8ab; --accent: #58c59d; --quote: #1c2e25; --line: #30493f; }
    * { box-sizing: border-box; }
    body { font-family: "Segoe UI", "Liberation Sans", Arial, sans-serif; margin: 0; color: var(--text); background: var(--app); }
    main { max-width: 1000px; min-height: 100vh; margin: 0 auto; padding: 0 24px 32px; background-color: var(--chat); background-image: radial-gradient(circle at 18px 18px, rgba(161,184,171,.045) 1.2px, transparent 1.4px), radial-gradient(circle at 4px 42px, rgba(161,184,171,.03) 1px, transparent 1.3px); background-size: 52px 52px, 64px 64px; }
    html[data-archive-embedded="true"] main { max-width: none; padding: 8px; }
    html.archive-following-latest { overflow-anchor: none; }
    body { font-family: Inter, system-ui, sans-serif; }
    header { position: static; margin: 0 -24px 20px; padding: 18px 24px; background: #1c2e25; border-bottom: 1px solid var(--line); }
    h1 { font-size: 22px; margin: 0 0 6px; }
    .meta { color: var(--muted); font-size: 13px; line-height: 1.5; }
    .search-match { display: block; color: #ffd166; border-bottom: 1px solid #ffd166; margin-bottom: 4px; }
    .coverage-partial { margin-top: 8px; padding: 8px 10px; color: #fff4ce; background: #4b3b12; border: 1px solid #8b6f22; border-radius: 6px; }
    .part-meta { margin-top: 10px; padding: 9px 11px; color: #c5d9d0; background: #16231e; border: 1px solid var(--line); border-radius: 7px; }
    .part-navigation { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px 18px; margin-top: 6px; }
    .day { width: fit-content; margin: 24px auto 12px; padding: 6px 12px; color: #c5d9d0; background: #1c2e25; border-radius: 8px; font-size: 12px; box-shadow: 0 1px 1px rgba(0,0,0,.2); }
    .message-row { display: flex; align-items: flex-end; gap: 7px; margin: 4px 0; }
    .message-row.outgoing { justify-content: flex-end; }
    .message-row.system { justify-content: center; margin: 8px 0; }
    .message { position: relative; width: fit-content; max-width: min(100%, 340px); background: var(--incoming); border-radius: 8px; padding: 6px; box-shadow: 0 1px 1px rgba(0,0,0,.22); }
    .outgoing .message { background: var(--outgoing); }
    .system .message { max-width: min(100%, 340px); background: #1c2e25; border: 1px solid var(--line); }
    .avatar { width: 28px; height: 28px; flex: 0 0 28px; border-radius: 50%; object-fit: cover; background: #294737; }
    .avatar-image { background-position: center; background-repeat: no-repeat; background-size: cover; }
    .archive-live-avatar { display: block; width: 100%; height: 100%; border-radius: inherit; object-fit: cover; }
    .avatar-fallback { display: grid; place-items: center; color: #c5d9d0; font-size: 12px; font-weight: 700; }
    .message-menu-button { display:none; position:absolute; top:2px; right:2px; width:24px; height:24px; padding:0; border:0; border-radius:5px; color:var(--muted); background:var(--incoming); font:20px system-ui; cursor:pointer; opacity:0; }
    .archive-icon-tooltip { position:fixed; z-index:200; max-width:calc(100vw - 8px); padding:4px 8px; border-radius:4px; background:var(--text); color:var(--app); font:13px/20px Inter,system-ui,sans-serif; pointer-events:none; }
    .archive-icon-tooltip { border-radius:6px; }
    .archive-form-open { display:none; cursor:pointer; padding:6px 12px; color:inherit; border:1px solid currentColor; border-radius:6px; background:transparent; }
    .archive-hosted-controls .archive-form-open { display:block; }
    .native-form ul { margin:.25rem 0 .6rem; padding-inline-start:1.4rem; }
    .native-card { min-width: min(240px, 100%); white-space: normal; }
    .native-card-title { font-weight: 700; }
    .native-card-text { white-space: pre-wrap; margin-top: 2px; }
    .native-card-footer { margin-top: 4px; color: var(--muted); font-size: 12px; }
    .native-card-actions { margin: 8px -8px 0; border-top: 1px solid var(--line); }
    .archive-hosted-controls .native-card-actions { margin-inline: -6px; }
    .native-action { display: flex; align-items: center; justify-content: center; gap: 8px; width: 100%; padding: 9px 12px; color: #21c063; font: inherit; font-weight: 600; text-align: center; list-style: none; border: 0; border-top: 1px solid var(--line); background: transparent; }
    .native-card-actions > .native-action:first-child, summary.native-action { border-top: 0; }
    summary.native-action, button.native-action { cursor: pointer; }
    summary.native-action::-webkit-details-marker { display: none; }
    .native-action-muted { color: var(--muted); font-weight: 400; }
    .native-icon { width: 18px; height: 18px; flex: 0 0 auto; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
    .native-sheet[open] > summary.native-action { border-bottom: 1px solid var(--line); }
    .native-sheet-label { padding: 8px 12px 0; font-weight: 700; }
    .native-sheet-rows { margin: 0; padding: 4px 12px 8px; list-style: none; }
    .native-sheet-rows li { display: flex; align-items: center; gap: 10px; padding: 5px 0; }
    .native-radio, .native-check { width: 16px; height: 16px; flex: 0 0 auto; border: 2px solid var(--muted); border-radius: 50%; }
    .native-check { border-radius: 3px; }
    .native-status { padding: 6px 4px 0; color: var(--muted); font-size: 12px; text-align: center; }
    .native-fill { display: none; }
    .archive-hosted-controls .native-fill { display: block; }
    .archive-hosted-controls .native-fill-fallback { display: none; }
    .archive-hosted-controls .archive-form-open.native-action { display: flex; border-radius: 0; }
    .archive-hosted-controls .message-menu-button { display:block; }
    .message:hover .message-menu-button,.message-menu-button:focus-visible { opacity:1; }
    .archive-hosted-controls .message { padding: 6px; }
    .archive-react-button { position:absolute; inset-inline-start:calc(100% + 4px); inset-block-start:4px; min-width:24px; min-height:24px; padding:0; border:0; border-radius:6px; color:var(--text); background:var(--incoming); font:18px system-ui; cursor:pointer; opacity:0; }
    .outgoing .archive-react-button { inset-inline:auto calc(100% + 4px); }
    .archive-selecting :is(.archive-react-button, .message-menu-button) { display:none; }
    .message-row:hover .archive-react-button, .message-row:focus-within .archive-react-button { opacity:1; }
    button.reaction, .archive-visual [role="button"] { cursor:pointer; }
    .reaction.archive-own-reaction { outline:1px solid var(--accent); outline-offset:-1px; }
    .reaction.archive-own-reaction::after { content:" ✓"; }
    .archive-selecting .message-row { cursor:pointer; position:relative; padding-inline-start:32px; user-select:none; }
    .archive-selecting .message-row > .archive-run-content, .archive-selecting .message-row > .message { pointer-events:none; }
    .archive-select-message { position:absolute; inset-inline-start:0; inset-block-start:5px; width:24px; height:24px; padding:0; border:1px solid var(--muted); border-radius:50%; color:transparent; background:var(--incoming); cursor:pointer; }
    .archive-select-message[aria-pressed="true"] { color:var(--text); background:var(--outgoing); border-color:var(--accent); }
    .archive-selection-notice:not(:empty) { position:fixed; z-index:200; inset:auto 8px 8px; width:fit-content; margin-inline:auto; padding:8px 12px; border:1px solid var(--line); border-radius:8px; color:var(--text); background:var(--notice); }
    .object-option label { display:flex; align-items:center; gap:6px; cursor:pointer; }
    .object-option input { accent-color:var(--accent); }
    .archive-poll-submit, .archive-poll-clear { margin:4px 4px 0 0; padding:4px 8px; border:1px solid var(--line); border-radius:6px; color:var(--text); background:var(--incoming); cursor:pointer; }
    :is(.archive-react-button, button.reaction, .archive-select-message, .archive-poll-submit, .archive-poll-clear, .archive-visual [role="button"]):focus-visible { outline:2px solid var(--accent); outline-offset:-2px; }
    @media(hover:none) { .archive-react-button { display:none; } }
    @media(max-width:480px) { .archive-react-button, .outgoing .archive-react-button { inset-inline:auto 30px; inset-block-start:2px; } }
    @media(hover:none) { .message-menu-button { opacity:1; } }
    .archive-forwarded { color: currentColor; opacity: .8; font-size: .85em; font-style: italic; margin-bottom: 4px; }
    a.archive-link-preview { display: flex; align-items: center; gap: 8px; max-width: 24rem; width: 100%; padding: 6px; margin-bottom: 5px; background: color-mix(in srgb, currentColor 8%, transparent); border-radius: 6px; color: inherit; text-decoration: none; white-space: normal; }
    a.archive-link-preview:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
    .archive-link-preview img { width: 48px; height: 48px; object-fit: cover; border-radius: 4px; }
    .archive-link-preview span { display: block; min-width: 0; overflow-wrap: anywhere; }
    .archive-link-preview small { display: block; opacity: .85; }
    .message-head { display: flex; gap: 10px; align-items: baseline; color: var(--muted); font-size: 11px; margin-bottom: 3px; }
    .author { color: #87d7b4; font-weight: 600; }
    .outgoing .author { color: #d5f1e1; }
    .quote { margin: 1px 0 6px; padding: 7px 9px; border-left: 4px solid #58c59d; border-radius: 6px; background: #162b21; color: #c5d9d0; }
    button.quote-link { display: block; width: 100%; border-top: 0; border-right: 0; border-bottom: 0; font: inherit; text-align: left; cursor: pointer; }
    button.quote-link:hover { background: #254336; }
    button.quote-link:focus-visible { outline: 2px solid var(--accent); outline-offset: 2px; }
    .quote-author { color: #58c59d; font-size: 12px; font-weight: 600; margin-bottom: 2px; }
    .quote-text { color: var(--muted); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .quote-object-text { white-space: pre-wrap; overflow: visible; text-overflow: clip; overflow-wrap: anywhere; }
    .body { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.45; }
    ${whatsAppFormattingCss.trim().split('\n').join('\n    ')}
    .message-kind { color: var(--muted); font-style: italic; }
    .reactions { display: flex; flex-wrap: wrap; gap: 4px; margin: 5px 0 -12px 4px; }
    .reaction { padding: 2px 7px; border: 1px solid #30493f; border-radius: 999px; background: #1c2e25; font-size: 13px; cursor: help; }
    .reaction-emoji { font-family: "Segoe UI Emoji", "Noto Color Emoji", "Apple Color Emoji", sans-serif; }
    .reaction-event-lead { margin-bottom: 6px; color: #c5d9d0; font-style: italic; }
    .reaction-event-emoji { margin-top: 7px; text-align: center; font-family: "Segoe UI Emoji", "Noto Color Emoji", "Apple Color Emoji", sans-serif; font-size: 22px; }
    .object-event-transition { margin-top: 7px; color: #a1b8ab; font-size: 12px; }
    .object-event-value { margin-top: 7px; text-align: center; font-weight: 600; }
    .object-card { margin-top: 7px; padding: 9px; border: 1px solid var(--line); border-radius: 7px; background: #162b21; white-space: normal; }
    .object-card > div:not([class]) { white-space: pre-wrap; }
    .quote .object-card { width: 100%; margin-top: 7px; white-space: normal; }
    .object-title { font-weight: 700; margin-bottom: 5px; }
    .object-option { display: flex; justify-content: space-between; gap: 16px; padding: 3px 0; border-top: 1px solid var(--line); }
    .object-option:first-of-type { border-top: 0; }
    .sticker-grid { display: flex; flex-wrap: wrap; gap: 8px; margin-top: 8px; }
    .sticker-grid figure { width: 96px; margin: 0; }
    .sticker-grid img { width: 96px; height: 96px; object-fit: contain; background: transparent; }
    .sticker-badge { display: block; margin-top: 2px; color: var(--muted); font-size: 11px; }
    .sticker-pack { display: block; width: max-content; max-width: 100%; margin: 0; padding: 0; border-radius: 8px; background: transparent; color: inherit; overflow: hidden; }
    .sticker-pack > summary { display: grid; grid-template-columns: 64px minmax(0, 1fr) auto; column-gap: 8px; row-gap: 2px; align-items: center; list-style: none; cursor: pointer; }
    .sticker-pack > summary::-webkit-details-marker { display: none; }
    .sticker-pack > summary::marker { content: ""; }
    .sticker-pack-summary > .sticker-pack-collage { grid-column: 1; grid-row: 1 / span 2; }
    .sticker-pack-summary > .sticker-pack-name { grid-column: 2; grid-row: 1; font-weight: 700; line-height: 1.25; overflow-wrap: anywhere; }
    .sticker-pack-summary > .sticker-pack-count { grid-column: 2; grid-row: 2; color: var(--muted); font-size: 13px; }
    .sticker-pack-summary > .sticker-pack-time { grid-column: 3; grid-row: 2; align-self: end; color: var(--muted); font-size: 11px; }
    .sticker-pack-collage { display: grid; grid-template-columns: 1fr 1fr; width: 64px; height: 64px; gap: 2px; }
    .sticker-pack-collage img, .sticker-pack-collage video, .sticker-choice img, .sticker-choice video, .sticker-pack-cell img, .sticker-pack-cell video { width: 100%; height: 100%; object-fit: contain; background: transparent; pointer-events: none; }
    .sticker-pack-view { grid-column: 1 / -1; display: block; margin: 8px 0 0; padding: 8px 10px; text-align: center; color: var(--accent); background: rgba(231, 240, 235, .08); border-radius: 6px; font-weight: 600; }
    details.sticker-pack:not([open]) > :not(summary) { display: none; }
    .sticker-pack-sheet { display: flex; flex-direction: column; gap: 12px; padding: 4px 0 10px; }
    .sticker-pack-sheet-bar { display: flex; align-items: flex-start; gap: 8px; }
    .sticker-pack-sheet-title { min-width: 0; }
    .sticker-pack-sheet .sticker-pack-name { font-weight: 700; line-height: 1.3; overflow-wrap: anywhere; }
    .sticker-pack-by { margin-top: 2px; color: var(--muted); font-size: 13px; }
    .sticker-pack-close { flex: 0 0 auto; width: 36px; height: 36px; border: 0; border-radius: 50%; background: transparent; color: var(--text); font-size: 22px; line-height: 1; cursor: pointer; }
    .sticker-pack-grid { display: grid; grid-template-columns: repeat(auto-fill, minmax(72px, 1fr)); gap: 8px; }
    .sticker-choice, .sticker-pack-cell { position: relative; aspect-ratio: 1; margin: 0; padding: 4px; border: 2px solid transparent; border-radius: 10px; background: transparent; color: inherit; }
    .sticker-choice { cursor: pointer; font: inherit; }
    .sticker-choice[aria-pressed="true"] { border-color: var(--accent); background: rgba(88, 197, 157, .16); }
    .sticker-choice-mark { display: none; position: absolute; top: 2px; right: 2px; width: 18px; height: 18px; border-radius: 50%; background: var(--accent); color: #071a14; font-size: 12px; line-height: 18px; text-align: center; font-weight: 700; }
    .sticker-choice[aria-pressed="true"] .sticker-choice-mark { display: block; }
    .sticker-pack-send { margin-top: 4px; padding: 10px 16px; border: 0; border-radius: 8px; background: var(--accent); color: #071a14; font: inherit; font-weight: 700; cursor: pointer; }
    .sticker-pack-send.is-sending { display: inline-flex; align-items: center; justify-content: center; gap: 8px; cursor: progress; }
    .sticker-pack-send-spin { width: 16px; height: 16px; flex: 0 0 auto; border: 2px solid rgba(7, 26, 20, .25); border-top-color: #071a14; border-radius: 50%; animation: sticker-pack-spin .7s linear infinite; }
    @keyframes sticker-pack-spin { to { transform: rotate(360deg); } }
    details.sticker-pack.sticker-pack-sheet-open { position: fixed; inset: 8px; bottom: 0; height: calc(100dvh - 8px); z-index: 60; display: flex; flex-direction: column; width: auto; max-width: none; margin: 0; padding: 0; border-radius: 12px; background: var(--chat); color: var(--text); border: 1px solid var(--line); box-shadow: 0 12px 40px rgba(0, 0, 0, .45); overflow: hidden; }
    details.sticker-pack.sticker-pack-sheet-open > summary { display: none; }
    details.sticker-pack.sticker-pack-sheet-open > .sticker-pack-sheet { position: absolute; inset: 0; display: flex; flex-direction: column; min-height: 0; gap: 0; padding: 0; overflow: hidden; }
    details.sticker-pack.sticker-pack-sheet-open .sticker-pack-sheet-bar { flex: 0 0 auto; align-items: flex-start; gap: 4px; padding: 8px 8px 4px; }
    details.sticker-pack.sticker-pack-sheet-open .sticker-pack-grid { flex: 1 1 auto; min-height: 0; align-content: start; overflow: auto; gap: 6px; padding: 8px 10px 76px; grid-template-columns: repeat(auto-fill, minmax(84px, 1fr)); }
    details.sticker-pack.sticker-pack-sheet-open .sticker-choice, details.sticker-pack.sticker-pack-sheet-open .sticker-pack-cell { padding: 2px; }
    details.sticker-pack.sticker-pack-sheet-open .sticker-pack-send { position: absolute; z-index: 2; left: 12px; right: 12px; bottom: 12px; width: auto; margin: 0; min-height: 44px; border-radius: 10px; }
    html:has(details.sticker-pack.sticker-pack-sheet-open) { overflow: hidden; }
    html:has(details.sticker-pack.sticker-pack-sheet-open) body::after { content: ""; position: fixed; left: 0; right: 0; bottom: 0; height: 48px; background: var(--chat); z-index: 50; pointer-events: none; }
    @media (max-width: 760px) {
      details.sticker-pack.sticker-pack-sheet-open { inset: 0; height: 100dvh; width: 100%; border: 0; border-radius: 0; box-shadow: none; }
      details.sticker-pack.sticker-pack-sheet-open .sticker-pack-sheet-bar { padding-top: max(6px, env(safe-area-inset-top)); }
      details.sticker-pack.sticker-pack-sheet-open .sticker-pack-send { bottom: max(12px, env(safe-area-inset-bottom)); }
    }
    @media (max-width: 480px) {
      details.sticker-pack.sticker-pack-sheet-open .sticker-pack-grid { grid-template-columns: repeat(4, minmax(0, 1fr)); }
    }
    .archive-view-state { display: block; width: 0; height: 0; overflow: hidden; }
    .tabs { display: flex; gap: 8px; margin: 20px 0; }
    .tabs a { border: 1px solid var(--line); border-radius: 999px; padding: 7px 13px; background: var(--incoming); color: var(--text); text-decoration: none; }
    .tabs .tab-messages { background: var(--accent); color: #071a14; border-color: var(--accent); }
    .archive-enhanced .tabs a { background: var(--incoming); color: var(--text); border-color: var(--line); }
    .archive-enhanced .tabs a[aria-current="page"] { background: var(--accent); color: #071a14; border-color: var(--accent); }
    .archive-hosted-controls .tabs { display: none; }
    html:not(.archive-enhanced) main #archive-view-media:target ~ .tabs .tab-messages, html:not(.archive-enhanced) main #archive-view-media-newest:target ~ .tabs .tab-messages, html:not(.archive-enhanced) main #archive-view-media-oldest:target ~ .tabs .tab-messages { background: var(--incoming); color: var(--text); border-color: var(--line); }
    html:not(.archive-enhanced) main #archive-view-media:target ~ .tabs .tab-media, html:not(.archive-enhanced) main #archive-view-media-newest:target ~ .tabs .tab-media, html:not(.archive-enhanced) main #archive-view-media-oldest:target ~ .tabs .tab-media { background: var(--accent); color: #071a14; border-color: var(--accent); }
    #messages-panel { display: block; }
    #media-panel { display: none; }
    .archive-enhanced.archive-media-view #messages-panel { display: none; }
    .archive-enhanced.archive-media-view #media-panel { display: block; }
    html:not(.archive-enhanced) main #archive-view-media:target ~ #messages-panel, html:not(.archive-enhanced) main #archive-view-media-newest:target ~ #messages-panel, html:not(.archive-enhanced) main #archive-view-media-oldest:target ~ #messages-panel { display: none; }
    html:not(.archive-enhanced) main #archive-view-media:target ~ #media-panel, html:not(.archive-enhanced) main #archive-view-media-newest:target ~ #media-panel, html:not(.archive-enhanced) main #archive-view-media-oldest:target ~ #media-panel { display: block; }
    .archive-order-controls { display: none; width: fit-content; margin: 0 auto 14px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 10px; background: #1c2e25; }
    .archive-enhanced .archive-order-controls { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 8px; }
    .archive-order-controls legend { float: left; margin-right: 4px; padding: 5px 4px; color: var(--muted); font-size: 12px; }
    .archive-order-option { display: inline-flex; align-items: center; min-height: 32px; padding: 5px 10px; border: 1px solid var(--line); border-radius: 999px; color: var(--text); cursor: pointer; }
    .archive-order-option:hover { border-color: var(--accent); }
    .archive-order-option:has(input:checked) { color: #071a14; background: var(--accent); border-color: var(--accent); }
    .archive-order-option:has(input:focus-visible) { outline: 3px solid rgba(88,197,157,.55); outline-offset: 2px; }
    .archive-order-option input { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); clip-path: inset(50%); white-space: nowrap; border: 0; }
    .archive-message-page { display: block; }
    #messages-panel:focus, #media-panel:focus, .archive-message-page:focus { outline: none; }
    .archive-enhanced:not([data-archive-show-all="true"]) .archive-message-page { min-height: 100vh; }
    .archive-enhanced .archive-message-page[hidden] { display: none; }
    .archive-timeline-entry[hidden], [hidden] { display: none !important; }
    .archive-focused-message { outline: 2px solid #58c59d; outline-offset: -2px; border-radius: 8px; background: rgba(88,197,157,.12); }
    .media-load-button { cursor: pointer; min-height: 48px; color: var(--text); background: var(--incoming); border: 1px solid var(--line); border-radius: 8px; }
    .message-pagination { display: none; flex-wrap: wrap; align-items: center; justify-content: center; gap: 7px; margin: 14px 0; color: var(--muted); font-size: 12px; }
    .archive-enhanced .message-pagination:not([hidden]) { display: flex; }
    .message-pagination-controls { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 6px; }
    .message-page-status { min-width: 170px; text-align: center; color: #c5d9d0; }
    .message-page-jump { display: inline-flex; align-items: center; justify-content: center; gap: 6px; }
    .message-page-jump label { display: inline-flex; align-items: center; gap: 5px; }
    .message-page-jump input { width: 70px; min-height: 30px; padding: 4px 7px; border: 1px solid var(--line); border-radius: 7px; color: var(--text); background: var(--chat); font: inherit; }
    .message-page-button { display: inline-flex; align-items: center; min-height: 30px; padding: 5px 9px; border: 1px solid var(--line); border-radius: 999px; background: var(--incoming); color: var(--text); cursor: pointer; text-decoration: none; }
    .message-page-button:hover { border-color: var(--accent); }
    .message-page-button[aria-disabled="true"] { color: var(--muted); cursor: default; opacity: .55; }
    .message-pagination-all { display: none; }
    .media-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 10px; }
    .media-item { background: var(--incoming); border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; }
    .archive-visual { position: relative; display: block; max-width: 100%; margin: 0; background: transparent; line-height: 0; vertical-align: top; }
    .archive-visual img, .archive-visual video { display: block; width: auto; height: auto; max-width: 100%; max-height: 200px; background: transparent; border-radius: 6px; }
    .archive-kind-badge { position: absolute; left: 6px; bottom: 6px; width: 22px; height: 22px; display: grid; place-items: center; border-radius: 6px; background: rgba(13, 21, 18, .72); color: #fff; pointer-events: none; }
    .archive-kind-badge svg { display: block; width: 14px; height: 14px; }
    .archive-sticker { display: block; margin: 0; background: transparent; line-height: 0; vertical-align: top; }
    .archive-sticker img { display: block; width: 120px; height: auto; max-width: 100%; background: transparent; }
    #archive-enlarge { position: fixed; inset: 0; z-index: 40; display: grid; place-items: center; padding: 24px; background: rgba(7, 16, 13, .82); }
    #archive-enlarge img { max-width: 92vw; max-height: 92vh; width: auto; height: auto; background: transparent; }
    #archive-enlarge button { position: absolute; top: 12px; right: 12px; min-height: 32px; padding: 6px 10px; border: 0; border-radius: 999px; background: #e7f0eb; color: #10211b; cursor: pointer; }
    .media-grid-unavailable { display: grid; place-items: center; min-height: 90px; margin-bottom: 12px; border: 1px dashed var(--line); border-radius: 6px; color: var(--muted); font-size: 12px; }
    .media-preview { margin: 8px 0 0; }
    .media-preview audio { display: block; width: 100%; }
    .media-preview figcaption { margin-top: 6px; color: var(--muted); font-size: 12px; line-height: 1.4; overflow-wrap: anywhere; }
    .media-conversation-link { color: #87d7b4; cursor: pointer; }
    button.media-conversation-link, .media-download-link { appearance: none; margin: 0; padding: 0; border: 0; background: transparent; color: #87d7b4; font: inherit; text-decoration: underline; cursor: pointer; }
    .media-actions { display: flex; flex-wrap: wrap; gap: 10px; margin-top: 5px; }
    a { color: #87d7b4; }
    @media (max-width: 680px) { main { padding-inline: 8px; } header { margin-inline: -8px; padding-inline: 8px; } }
    @media print {
      header { position: static; }
      .tabs, .archive-view-state, .archive-order-controls, .message-pagination, .message-pagination-all { display: none !important; }
      #messages-panel, .archive-message-page, .archive-message-page[hidden] { display: block !important; }
      .archive-message-page { min-height: 0 !important; }
      #media-panel { display: none !important; }
      .archive-media-view #messages-panel { display: none !important; }
      .archive-media-view #media-panel { display: block !important; }
      html:not(.archive-enhanced) main #archive-view-media:target ~ #messages-panel, html:not(.archive-enhanced) main #archive-view-media-newest:target ~ #messages-panel, html:not(.archive-enhanced) main #archive-view-media-oldest:target ~ #messages-panel { display: none !important; }
      html:not(.archive-enhanced) main #archive-view-media:target ~ #media-panel, html:not(.archive-enhanced) main #archive-view-media-newest:target ~ #media-panel, html:not(.archive-enhanced) main #archive-view-media-oldest:target ~ #media-panel { display: block !important; }
    }
  </style>
  ${input.operatorRowState ? `<style>
    .archive-message-marks { display: inline-flex; gap: 3px; align-items: center; }
    .archive-message-marks svg { display: block; width: 11px; height: 11px; fill: none; stroke: currentColor; stroke-width: 1.8; stroke-linecap: round; stroke-linejoin: round; }
    .archive-message-marks [hidden] { display: none; }
  </style>` : ''}
  ${input.operatorDelivery ? `<style>
    .archive-delivery:not([hidden]) { display: inline-block; inline-size: 1.5em; text-align: center; color: var(--muted); line-height: 1; user-select: none; }
    .archive-delivery::before { content: "✓✓"; letter-spacing: -.3em; padding-inline-end: .3em; }
    .archive-delivery[data-status="sent"]::before { content: "✓"; letter-spacing: normal; padding-inline-end: 0; }
    .archive-delivery[data-status="read"] { color: #51c7f0; }
    .message > .archive-delivery:not([hidden]) { display: block; block-size: 1em; margin-inline-start: auto; }
    .archive-pending-status { display: flex; flex-wrap: wrap; align-items: center; justify-content: flex-end; gap: .35rem; margin-block-start: .2rem; color: var(--muted); font-size: .75rem; }
    .archive-pending-clock { position: relative; }
    .archive-delivery.archive-pending-clock::before { content: ""; position: absolute; inset: 50% auto auto 50%; translate: -50% -50%; box-sizing: border-box; inline-size: .8rem; block-size: .8rem; border: 1px solid currentColor; border-radius: 50%; padding: 0; }
    .archive-pending-clock::after { content: ""; position: absolute; inset: 24% 32% 48% 48%; border-inline-start: 1px solid currentColor; border-block-end: 1px solid currentColor; }
    .archive-pending-status:empty { display: none; }
    [data-archive-pending-status="failed"] .archive-pending-status { justify-content: flex-start; }
    .archive-pending-actions { display: flex; flex-wrap: wrap; gap: .35rem; }
    .archive-pending-actions button { padding: .2rem .45rem; border: 1px solid currentColor; border-radius: .35rem; font: inherit; color: inherit; background: transparent; cursor: pointer; }
  </style>` : ''}<style id="archive-avatar-assets">${renderAvatarAssetCss(avatarAssets)}</style>
</head>
<body>
  <main>
    ${embedded ? '' : `<header>
      <h1>${escapeHtml(input.chatTitle)}</h1>
      <div class="meta">
        <div>Chat ID: ${escapeHtml(input.chatId)}</div>
        ${input.communityTitle ? `<div>Community: ${escapeHtml(input.communityTitle)}</div>` : ''}
        <div>Exported by: ${escapeHtml(input.actorWid)}</div>
        <div>Generated at: ${escapeHtml(archiveDate(input.generatedAt, input.locale))}</div>
        ${input.since ? `<div>Since: ${escapeHtml(archiveDate(input.since, input.locale))}</div>` : ''}
        ${input.until ? `<div>Until: ${escapeHtml(archiveDate(input.until, input.locale))}</div>` : ''}
        ${renderArchiveCoverage(input)}
        ${input.messages.length !== input.messageCount ? `<div>Timeline entries: ${input.messages.length}</div>` : ''}
        ${renderHtmlPartMetadata(input.part, input.locale)}
      </div>
    </header>`}
    ${renderHtmlArchiveViewStates(messagePages.length)}
    <nav class="tabs" aria-label="Archive sections"><a class="tab-messages" data-archive-messages-link href="#archive-view-message-newest-page-1">${input.locale === 'pt-PT' ? 'Mensagens' : 'Messages'}</a><a class="tab-media" data-archive-media-link href="#archive-view-media-newest">${input.locale === 'pt-PT' ? 'Multimédia' : 'Media'} (${media.length})</a></nav>
    <section id="messages-panel" tabindex="-1" aria-label="${text.messagesTab}">
      ${embedded ? '' : renderHtmlAgeOrderControls(input.messages.length, input.locale)}
      ${renderSnippetGap(input, 'before')}
      <div class="archive-message-pages" id="archive-message-pages" data-page-size="${DEFAULT_CHAT_ARCHIVE_HTML_TIMELINE_ENTRIES_PER_PAGE}">
      ${messagePages.map((messages, index) => renderHtmlMessagePage({
        operatorDelivery: input.operatorDelivery,
        operatorRowState: input.operatorRowState,
        operatorMessageContexts: input.operatorMessageContexts,
        messages,
        pageNumber: index + 1,
        pageCount: messagePages.length,
        paginated: paginatedMessages,
        embeddedMedia: input.embeddedMedia,
        linkedMediaUrlForId: input.linkedMediaUrlForId,
        offerStickerSend: input.offerStickerSend,
        avatarAssets,
        timelineIndex,
        locale: input.locale
      })).join('\n')}
      </div>
      ${renderSnippetGap(input, 'after')}
      ${paginatedMessages ? renderHtmlShowAllMessagePagesNavigation(input.messages.length, messagePages.length) : ''}
    </section>
    <section id="media-panel" tabindex="-1" aria-label="${text.mediaTab}">
      <div class="media-list">${media.map((entry) => renderHtmlMediaItem(
        entry,
        messagePage,
        timelineIndex,
        input.embeddedMedia,
        input.linkedMediaUrlForId,
        input.locale,
        input.mediaBrowser === true
      )).join('\n')}</div>
    </section>
  </main>
  <script>${CHAT_ARCHIVE_HTML_ENHANCEMENT_SCRIPT}</script>${input.operatorDelivery ? `
  <script>${ARCHIVE_DELIVERY_FRAME_SCRIPT}</script>` : ''}
</body>
</html>`;
}

function htmlMessagePages(messages: ChatArchiveTranscriptMessage[]): ChatArchiveTranscriptMessage[][] {
  if (messages.length === 0) {
    return [[]];
  }
  const pages: ChatArchiveTranscriptMessage[][] = [];
  for (let index = 0; index < messages.length; index += DEFAULT_CHAT_ARCHIVE_HTML_TIMELINE_ENTRIES_PER_PAGE) {
    pages.push(messages.slice(index, index + DEFAULT_CHAT_ARCHIVE_HTML_TIMELINE_ENTRIES_PER_PAGE));
  }
  return pages;
}

function renderHtmlArchiveViewStates(pageCount: number): string {
  const messagePageStates = (['newest', 'oldest'] as const).flatMap((order) =>
    Array.from({ length: pageCount }, (_, index) =>
      `<span class="archive-view-state" id="archive-view-message-${order}-page-${index + 1}" aria-hidden="true"></span>`
    )
  );
  return [
    ...messagePageStates,
    ...Array.from({ length: pageCount }, (_, index) =>
      `<span class="archive-view-state" id="archive-view-message-page-${index + 1}" aria-hidden="true"></span>`
    ),
    ...(pageCount > 1
      ? [
          `<span class="archive-view-state" id="archive-view-message-newest-all" aria-hidden="true"></span>`,
          `<span class="archive-view-state" id="archive-view-message-oldest-all" aria-hidden="true"></span>`,
          `<span class="archive-view-state" id="archive-view-message-all" aria-hidden="true"></span>`
        ]
      : []),
    '<span class="archive-view-state" id="archive-view-media-newest" aria-hidden="true"></span>',
    '<span class="archive-view-state" id="archive-view-media-oldest" aria-hidden="true"></span>',
    '<span class="archive-view-state" id="archive-view-media" aria-hidden="true"></span>'
  ].join('\n    ');
}

function renderHtmlAgeOrderControls(timelineEntryCount: number, locale?: 'en' | 'pt-PT'): string {
  const text = archiveCopy[locale === 'pt-PT' ? 'pt' : 'en'];
  if (timelineEntryCount < 2) {
    return '';
  }
  return `<fieldset class="archive-order-controls">
    <legend>${text.order}</legend>
    <label class="archive-order-option" for="archive-order-newest"><input type="radio" id="archive-order-newest" name="archive-start-position" value="newest" checked>${text.newest}</label>
    <label class="archive-order-option" for="archive-order-oldest"><input type="radio" id="archive-order-oldest" name="archive-start-position" value="oldest">${text.oldest}</label>
  </fieldset>`;
}

function renderHtmlMessagePage(input: {
  operatorDelivery?: OperatorDeliveryTicks | undefined;
  operatorRowState?: ReadonlyMap<string, OperatorArchiveRowState> | undefined;
  operatorMessageContexts?: ReadonlyMap<string,OperatorArchiveMessageContext> | undefined;
  locale?: 'en' | 'pt-PT' | undefined;
  messages: ChatArchiveTranscriptMessage[];
  pageNumber: number;
  pageCount: number;
  paginated: boolean;
  embeddedMedia: Map<string, EmbeddedArchiveMedia>;
  linkedMediaUrlForId: ((mediaId: string) => string) | undefined;
  offerStickerSend?: boolean | undefined;
  avatarAssets: Map<string, string>;
  timelineIndex: ReadonlyMap<ChatArchiveTranscriptMessage, number>;
}): string {
  const pageLabel = input.paginated
    ? `Message page ${input.pageNumber} of ${input.pageCount}`
    : 'Messages';
  const navigation = input.paginated
    ? renderHtmlMessagePageNavigation(input.pageNumber, input.pageCount, input.locale)
    : '';
  return `<section class="archive-message-page" id="archive-message-page-${input.pageNumber}" role="region" aria-label="${pageLabel}" tabindex="-1">
    ${navigation}
    <div class="archive-message-page-entries">
      ${input.messages.map((message, pageIndex) => renderHtmlTimelineEntry({
        operatorDelivery: input.operatorDelivery,
        operatorRowState: input.operatorRowState,
        operatorMessageContexts: input.operatorMessageContexts,
        message,
        showDay: pageIndex === 0
          || input.messages[pageIndex - 1]?.timestamp.toISOString().slice(0, 10)
            !== message.timestamp.toISOString().slice(0, 10),
        timelineIndex: input.timelineIndex.get(message) ?? 0,
        embeddedMedia: input.embeddedMedia,
        linkedMediaUrlForId: input.linkedMediaUrlForId,
        offerStickerSend: input.offerStickerSend,
        avatarAssets: input.avatarAssets,
        locale: input.locale
      })).join('\n')}
    </div>
    ${navigation}
  </section>`;
}

function renderHtmlTimelineEntry(input: {
  operatorDelivery?: OperatorDeliveryTicks | undefined;
  operatorRowState?: ReadonlyMap<string, OperatorArchiveRowState> | undefined;
  operatorMessageContexts?: ReadonlyMap<string,OperatorArchiveMessageContext> | undefined;
  message: ChatArchiveTranscriptMessage;
  showDay: boolean;
  timelineIndex: number;
  embeddedMedia: Map<string, EmbeddedArchiveMedia>;
  linkedMediaUrlForId: ((mediaId: string) => string) | undefined;
  offerStickerSend?: boolean | undefined;
  avatarAssets: Map<string, string>;
  locale?: 'en' | 'pt-PT' | undefined;
}): string {
  const day = input.message.timestamp.toISOString().slice(0, 10);
  const operatorContext = input.message.kind === 'message' ? input.operatorMessageContexts?.get(input.message.id) : undefined;
  const deletion = input.operatorRowState?.has(input.message.id) && ['message_deleted', 'revoked'].includes(input.message.type);
  const deletedMessage = deletion ? input.message.reply?.messageId : undefined;
  const domId = input.message.kind === 'reaction-event' && input.message.reactionEvent?.lineKey
    ? input.message.reactionEvent.lineKey
    : input.message.id;
  const reactionTarget = input.message.reactionEvent?.lineTargetId;
  const objectEvent = input.message.objectStateEvent?.event;
  const stateOrder = objectEvent ? ` data-archive-state-kind="${objectEvent.eventKind}" data-archive-state-source="${escapeHtml(objectEvent.sourceWaMsgId)}"${
    objectEvent.receivedAt ? ` data-archive-state-received="${objectEvent.receivedAt.getTime()}"` : ''
  }` : '';
  const liveTarget = input.message.liveArrival ? 'arrival' : input.message.liveRefresh ? 'refresh' : undefined;
  const liveAttrs = `${liveTarget ? ` data-archive-live-target="${liveTarget}"` : ''}${input.message.contentSync ? ' data-archive-content-sync="1"' : ''}${input.message.reactionSync ? ' data-archive-reaction-sync="1"' : ''}${reactionTarget ? ` data-archive-reaction-key="${escapeHtml(input.message.reactionEvent?.lineKey ?? domId)}" data-archive-reaction-target="${escapeHtml(reactionTarget)}"` : ''}`;
  const speakerKey = input.message.speakerIdentityId ?? input.message.author.reference
    ?? (input.message.author.name || input.message.id);
  const speaker = !input.linkedMediaUrlForId || input.message.direction === 'system' ? ''
    : operatorContext?.fromMe ? 'own' : createHash('sha256')
    .update(speakerKey).digest('hex').slice(0, 12);
  return `<div class="archive-timeline-entry"${input.linkedMediaUrlForId ? ` data-archive-message-id="${escapeHtml(domId)}" data-archive-message-kind="${input.message.kind}"${domId !== input.message.id ? ` data-archive-sort-id="${escapeHtml(input.message.id)}"` : ''}${stateOrder}${speaker ? ` data-archive-speaker="${speaker}"` : ''}${liveAttrs}${deletion && !deletedMessage ? ' data-archive-deleted=""' : ''}${deletedMessage ? ` data-archive-deleted-message="${escapeHtml(deletedMessage)}"` : ''}${operatorContext ? ` data-archive-menu-context="${escapeHtml(JSON.stringify(operatorContext))}"` : ''}${input.message.kind === 'message' ? ` data-archive-copy-text="${escapeHtml(input.message.text)}"` : ''}` : ''}${input.message.kind === 'message' ? ` data-archive-message-type="${escapeHtml(input.message.type)}"` : ''} data-archive-index="${input.timelineIndex}" data-archive-timestamp="${input.message.timestamp.getTime()}" data-archive-day="${day}" tabindex="-1">
    <div class="day"${input.showDay ? '' : ' hidden'}>${escapeHtml(archiveDate(new Date(`${day}T00:00:00Z`), input.locale, true))}</div>
    ${renderHtmlMessage(
      input.message,
      input.embeddedMedia,
      input.linkedMediaUrlForId,
      input.avatarAssets,
      input.locale,
      input.offerStickerSend, Boolean(operatorContext),
      input.message.kind === 'message' ? input.operatorDelivery?.get(input.message.id) : undefined,
      input.message.kind === 'message' ? input.operatorRowState?.get(input.message.id) : undefined
    )}
  </div>`;
}

function renderHtmlMessagePageNavigation(pageNumber: number, pageCount: number, locale?: 'en' | 'pt-PT'): string {
  const text = archiveCopy[locale === 'pt-PT' ? 'pt' : 'en'];
  const first = pageNumber === 1
    ? `<span class="message-page-button" aria-disabled="true">${text.first}</span>`
    : `<a class="message-page-button" data-archive-page-link="1" href="#archive-view-message-newest-page-1" aria-label="First message page">${text.first}</a>`;
  const previous = pageNumber === 1
    ? `<span class="message-page-button" aria-disabled="true">${text.previous}</span>`
    : `<a class="message-page-button" data-archive-page-link="${pageNumber - 1}" href="#archive-view-message-newest-page-${pageNumber - 1}" aria-label="Previous message page">${text.previous}</a>`;
  const next = pageNumber === pageCount
    ? `<span class="message-page-button" aria-disabled="true">${text.next}</span>`
    : `<a class="message-page-button" data-archive-page-link="${pageNumber + 1}" href="#archive-view-message-newest-page-${pageNumber + 1}" aria-label="Next message page">${text.next}</a>`;
  const last = pageNumber === pageCount
    ? `<span class="message-page-button" aria-disabled="true">${text.last}</span>`
    : `<a class="message-page-button" data-archive-page-link="${pageCount}" href="#archive-view-message-newest-page-${pageCount}" aria-label="Last message page">${text.last}</a>`;
  const jump = `<form class="message-page-jump" data-archive-page-jump aria-label="${text.page} ${pageNumber} ${locale === 'pt-PT' ? 'de' : 'of'} ${pageCount}">
    <label><span>${text.page}</span><input type="number" min="1" max="${pageCount}" value="${pageNumber}" inputmode="numeric" aria-label="${text.pageInput}"></label>
    <span>/ ${pageCount}</span><button type="submit" class="message-page-button">${text.go}</button>
  </form>`;
  return `<nav class="message-pagination" aria-label="Message page navigation">
    <div class="message-pagination-controls">${first}${previous}</div>
    <span class="message-page-status" aria-current="page">${jump}</span>
    <div class="message-pagination-controls">${next}${last}<a class="message-page-button" data-archive-all-link href="#archive-view-message-newest-all">Show all</a></div>
  </nav>`;
}

function renderHtmlShowAllMessagePagesNavigation(timelineEntryCount: number, lastPage: number): string {
  return `<nav class="message-pagination message-pagination-all" aria-label="Message page navigation">
    <span class="message-page-status">Showing all ${timelineEntryCount} timeline entries</span>
    <a class="message-page-button" data-archive-start-page-link href="#archive-view-message-newest-page-1">Return to page 1</a>
  </nav>`;
}

function renderPdfHtmlExport(input: ArchiveRenderInput): string {
  const days = groupMessagesByDay(input.messages);
  const avatarAssets = collectAvatarAssets(input.messages);
  return `<!doctype html>
<html lang="${input.locale ?? 'en'}">
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(input.chatTitle)} archive</title>
  <style>
    @page { size: 108mm 192mm; margin: 0; }
    html { background: #101b17; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    * { box-sizing: border-box; }
    body { font-family: Arial, "Liberation Sans", sans-serif; margin: 0; color: #e7f0eb; background: #101b17; font-size: 14pt; line-height: 1.35; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    main { padding: 5mm; box-decoration-break: clone; -webkit-box-decoration-break: clone; width: 100%; }
    header { border-bottom: 1px solid #30493f; margin-bottom: 14px; padding: 10px; background: #16231e; }
    h1 { font-size: 18pt; margin: 0 0 6px; font-weight: 700; }
    .meta { color: #a1b8ab; font-size: 11pt; line-height: 1.4; overflow-wrap: anywhere; }
    .search-match { display: block; color: #ffd166; border-bottom: 1px solid #ffd166; margin-bottom: 4px; }
    .coverage-partial { margin-top: 6px; padding: 5px 7px; color: #fff4ce; background: #4b3b12; border: 1px solid #8b6f22; border-radius: 4px; }
    .day { width: fit-content; margin: 16px auto 8px; padding: 4px 9px; color: #c5d9d0; background: #1c2e25; border-radius: 6px; font-size: 11pt; font-weight: 700; break-after: avoid; }
    .message-row { position: relative; display: block; padding-left: 28px; margin: 5px 0; }
    .message-row.outgoing { padding-left: 0; padding-right: 28px; }
    .outgoing .message { margin-left: auto; }
    .outgoing .avatar { left: auto; right: 0; }
    .message-row.system { margin: 8px 0; }
    .message { width: fit-content; max-width: 100%; background: #16231e; border-radius: 6px; padding: 6px 8px; break-inside: auto; box-decoration-break: clone; -webkit-box-decoration-break: clone; orphans: 2; widows: 2; }
    .outgoing .message { background: #254336; }
    .system .message { max-width: 100%; border: 1px solid #30493f; background: #1c2e25; }
    .avatar { position: absolute; left: 0; top: 5px; width: 22px; height: 22px; flex: 0 0 22px; border-radius: 50%; object-fit: cover; background: #294737; }
    .avatar-image { background-position: center; background-repeat: no-repeat; background-size: cover; }
    .avatar-fallback { display: grid; place-items: center; color: #c5d9d0; font-size: 11pt; font-weight: 700; }
    ${renderAvatarAssetCss(avatarAssets)}
    .archive-forwarded { color: currentColor; opacity: .8; font-size: .85em; font-style: italic; margin-bottom: 4px; }
    a.archive-link-preview { display: flex; align-items: center; gap: 8px; max-width: 24rem; width: 100%; padding: 6px; margin-bottom: 5px; background: color-mix(in srgb, currentColor 8%, transparent); border-radius: 6px; color: inherit; text-decoration: none; white-space: normal; }
    a.archive-link-preview:focus-visible { outline: 2px solid currentColor; outline-offset: 2px; }
    .archive-link-preview img { width: 48px; height: 48px; object-fit: cover; border-radius: 4px; }
    .archive-link-preview span { display: block; min-width: 0; overflow-wrap: anywhere; }
    .archive-link-preview small { display: block; opacity: .85; }
    .message-head { break-after: avoid; display: flex; flex-wrap: wrap; gap: 8px; align-items: baseline; color: #a1b8ab; font-size: 11pt; margin-bottom: 3px; }
    .author { color: #87d7b4; font-weight: 700; }
    .outgoing .author { color: #d5f1e1; }
    .quote { margin: 1px 0 5px; padding: 5px 7px; border-left: 3px solid #58c59d; border-radius: 4px; background: #162b21; }
    .quote-author { color: #58c59d; font-weight: 700; font-size: 11pt; }
    .quote-text { color: #a1b8ab; font-size: 11pt; white-space: pre-wrap; overflow-wrap: anywhere; }
    .quote-object-text { white-space: pre-wrap; overflow: visible; text-overflow: clip; overflow-wrap: anywhere; }
    .body { white-space: normal; overflow-wrap: anywhere; }
    .message-text { white-space: pre-wrap; }
    ${whatsAppFormattingCss.trim().split('\n').join('\n    ')}
    .message-kind { color: #a1b8ab; font-style: italic; }
    .reactions { margin: 4px 0 -10px 3px; }
    .reaction { display: inline-block; margin-right: 3px; padding: 1px 5px; border: 1px solid #30493f; border-radius: 999px; background: #1c2e25; }
    .reaction-emoji { font-family: "Noto Color Emoji", "Segoe UI Emoji", "Apple Color Emoji", sans-serif; }
    .reaction-event-lead { margin-bottom: 5px; color: #c5d9d0; font-style: italic; }
    .reaction-event-emoji { margin-top: 5px; text-align: center; font-family: "Noto Color Emoji", "Segoe UI Emoji", "Apple Color Emoji", sans-serif; font-size: 17px; }
    .object-event-transition { margin-top: 5px; color: #a1b8ab; font-size: 11pt; }
    .object-event-value { margin-top: 5px; text-align: center; font-weight: 700; }
    .object-card { margin-top: 6px; padding: 6px; border: 1px solid #30493f; border-radius: 5px; background: #162b21; }
    .quote .object-card { width: 100%; margin-top: 6px; white-space: normal; }
    .object-title { font-weight: 700; margin-bottom: 4px; }
    .object-option { display: flex; justify-content: space-between; gap: 10px; padding: 2px 0; border-top: 1px solid #30493f; }
    .native-card { min-width: 200pt; white-space: normal; }
    .native-card-title { font-weight: 700; }
    .native-card-text { white-space: pre-wrap; margin-top: 2px; }
    .native-card-footer { margin-top: 3px; color: #a1b8ab; font-size: 9pt; }
    .native-card-actions { margin: 6px -8px 0; border-top: 1px solid #30493f; }
    .native-action { display: flex; align-items: center; justify-content: center; gap: 6px; padding: 5px 8px; color: #21c063; font-weight: 600; text-align: center; list-style: none; border-top: 1px solid #30493f; }
    .native-card-actions > .native-action:first-child, summary.native-action { border-top: 0; }
    summary.native-action::-webkit-details-marker { display: none; }
    .native-action-muted { color: #a1b8ab; font-weight: 400; }
    .native-icon { width: 12pt; height: 12pt; flex: 0 0 auto; fill: none; stroke: currentColor; stroke-width: 2; stroke-linecap: round; stroke-linejoin: round; }
    .native-sheet[open] > summary.native-action { border-bottom: 1px solid #30493f; }
    .native-sheet-label { padding: 5px 8px 0; font-weight: 700; }
    .native-sheet-rows { margin: 0; padding: 2px 8px 5px; list-style: none; }
    .native-sheet-rows li { display: flex; align-items: center; gap: 6px; padding: 2px 0; }
    .native-radio, .native-check { width: 9pt; height: 9pt; flex: 0 0 auto; border: 1.5pt solid #a1b8ab; border-radius: 50%; }
    .native-check { border-radius: 2pt; }
    .native-status { padding: 4px 2px 0; color: #a1b8ab; font-size: 9pt; text-align: center; }
    .native-fill { display: none; }
    .sticker-grid { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
    .sticker-grid figure { width: 72px; margin: 0; }
    .sticker-grid img { width: 72px; height: 72px; object-fit: contain; }
    .sticker-badge { display: block; margin-top: 2px; font-size: 10px; }
    .media-preview { margin: 8px 0 0; break-inside: avoid; page-break-inside: avoid; }
    .media-preview img { display: block; max-width: 100%; max-height: 40mm; width: auto; height: auto; object-fit: contain; border-radius: 4px; background: #0d1512; }
    .media-preview figcaption, .media-note { margin-top: 5px; color: #a1b8ab; font-size: 11pt; line-height: 1.35; overflow-wrap: anywhere; }
    a { color: #87d7b4; text-decoration: none; }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>${escapeHtml(input.chatTitle)}</h1>
      <div class="meta">
        ${input.communityTitle ? `<div>Community: ${escapeHtml(input.communityTitle)}</div>` : ''}
        <div>Generated at: ${escapeHtml(archiveDate(input.generatedAt, input.locale))}</div>
        ${input.since ? `<div>Since: ${escapeHtml(archiveDate(input.since, input.locale))}</div>` : ''}
        ${input.until ? `<div>Until: ${escapeHtml(archiveDate(input.until, input.locale))}</div>` : ''}
        ${renderArchiveCoverage(input)}
        ${input.messages.length !== input.messageCount ? `<div>Timeline entries: ${input.messages.length}</div>` : ''}
      </div>
    </header>
    ${renderSnippetGap(input, 'before')}
    ${days.map(([day, messages]) => `
      <section>
        <div class="day">${escapeHtml(archiveDate(new Date(`${day}T00:00:00Z`), input.locale, true))}</div>
        ${messages.map((message) => renderPdfMessage(message, input.embeddedMedia, avatarAssets, input.locale)).join('\n')}
      </section>
    `).join('\n')}
    ${renderSnippetGap(input, 'after')}
  </main>
</body>
</html>`;
}

function renderHtmlMessage(
  message: ChatArchiveTranscriptMessage,
  embeddedMedia: Map<string, EmbeddedArchiveMedia>,
  linkedMediaUrlForId: ((mediaId: string) => string) | undefined,
  avatarAssets: Map<string, string>,
  locale?: 'en' | 'pt-PT',
  offerStickerSend?: boolean,
  operatorForm = false,
  delivery?: { documentId: string; status: DeliveryTick | undefined },
  operatorState?: OperatorArchiveRowState
): string {
  if (message.reactionEvent) {
    return renderReactionEvent(message, avatarAssets, Boolean(linkedMediaUrlForId), locale);
  }
  if (message.objectStateEvent) {
    return renderObjectStateEvent(message, avatarAssets, Boolean(linkedMediaUrlForId));
  }
  const body = renderHtmlMessageBody(message, embeddedMedia, linkedMediaUrlForId, locale, offerStickerSend, operatorForm, operatorState?.poll);
  const article = `<article class="message">
    ${renderSearchMatch(message, locale)}
    <div class="message-head"><span class="author">${escapeHtml(message.author.name)}</span>${archiveTime(message.timestamp, locale)}${operatorState ? renderMessageMarks(operatorState, locale) : ''}</div>
    ${renderForwardedLabel(message, locale)}
    ${renderReply(message, Boolean(linkedMediaUrlForId))}
    <div class="body">${body}</div>
    ${renderReactions(message, operatorState?.ownReaction)}${delivery ? renderDeliveryTick(delivery.documentId, delivery.status, locale) : ''}
  </article>`;
  return renderBubbleRow(message.direction, message.author, article, avatarAssets);
}

function forwardedLabel(message: ChatArchiveTranscriptMessage, locale?: ArchiveLocale): string {
  const many = (message.archiveContent?.forwardingScore ?? 0) >= 4;
  if (!many && !message.archiveContent?.forwarded) return '';
  if (locale === 'pt-PT') return many ? 'Reencaminhada muitas vezes' : 'Reencaminhada';
  return many ? 'Forwarded many times' : 'Forwarded';
}

function renderForwardedLabel(message: ChatArchiveTranscriptMessage, locale?: ArchiveLocale): string {
  const label = forwardedLabel(message, locale);
  return label ? `<div class="archive-forwarded">${label}</div>` : '';
}

function renderLinkPreview(message: ChatArchiveTranscriptMessage): string {
  const preview = archiveLinkPreviewSchema.safeParse(message.archiveContent?.linkPreview).data;
  if (!preview) return '';
  return `<a class="archive-link-preview" href="${escapeHtml(preview.url)}" target="_blank" rel="noreferrer">${preview.thumbnailJpeg
    ? `<img alt="" src="data:image/jpeg;base64,${escapeHtml(preview.thumbnailJpeg)}">` : ''}<span>${preview.title
    ? `<strong>${escapeHtml(preview.title)}</strong>` : ''}${preview.description
    ? `<small>${escapeHtml(preview.description)}</small>` : ''}<small>${escapeHtml(new URL(preview.url).host)}</small></span></a>`;
}

function renderMessageMarks(state: OperatorArchiveRowState, locale?: ArchiveLocale): string {
  const pt = locale === 'pt-PT';
  const expiry = state.marks.pinExpiresAt;
  return `<span class="archive-message-marks" data-archive-marks="${escapeHtml(state.documentId)}">
    <span role="img" aria-label="${pt ? 'Com estrela' : 'Starred'}" data-archive-star${state.marks.starred ? '' : ' hidden'}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="m12 3 2.8 5.7 6.2.9-4.5 4.4 1.1 6.2-5.6-2.9-5.6 2.9 1.1-6.2L3 9.6l6.2-.9Z"/></svg></span>
    <span role="img" aria-label="${pt ? 'Afixada' : 'Pinned'}" data-archive-pin="${expiry ?? ''}"${expiry ? '' : ' hidden'}><svg viewBox="0 0 24 24" aria-hidden="true"><path d="M12 17v5M5 17h14v-2l-3-3V5h2V3H6v2h2v7l-3 3Z"/></svg></span>
  </span>`;
}

function renderDeliveryTick(id: string, tick: DeliveryTick | undefined, locale?: 'en' | 'pt-PT'): string {
  const attributes = tick ? `data-status="${tick}" role="img" aria-label="${archiveDeliveryLabels[locale ?? 'en'][tick]}"` : 'role="img" hidden';
  return `<span class="archive-delivery" data-archive-delivery="${escapeHtml(id)}" ${attributes}></span>`;
}

import { formAnswerRows } from '../whatsappControls/nativeContent';

// Native prompts are drawn as WhatsApp draws them: the card's title, text and footer, then one action row per
// reply button, or one row that opens a selection list or a form. A list or form sheet opens on click; a PDF prints it open.
const NATIVE_REPLY_ICON='<svg class="native-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 14 4 9l5-5"/><path d="M4 9h10.5a5.5 5.5 0 0 1 0 11H11"/></svg>';
const NATIVE_LIST_ICON='<svg class="native-icon" viewBox="0 0 24 24" aria-hidden="true"><path d="M9 6h12M9 12h12M9 18h12"/><path d="M4 6h.01M4 12h.01M4 18h.01"/></svg>';
const NATIVE_FORM_ICON='<svg class="native-icon" viewBox="0 0 24 24" aria-hidden="true"><rect x="5" y="3" width="14" height="18" rx="2"/><path d="M9 8h6M9 12h6M9 16h4"/></svg>';

function nativeCardHead(title:string|undefined, text:string|undefined, footer:string|undefined):string {
  return (title?'<div class="native-card-title">'+escapeHtml(title)+'</div>':'')
    +(text?'<div class="native-card-text">'+whatsAppTextHtml(text)+'</div>':'')
    +(footer?'<div class="native-card-footer">'+escapeHtml(footer)+'</div>':'');
}

function nativeSheet(icon:string, label:string, sheet:string, print:boolean, extraClass=''):string {
  return '<details class="native-card-actions native-sheet'+extraClass+'"'+(print?' open':'')+'><summary class="native-action">'+icon+'<span>'+escapeHtml(label)+'</span></summary>'+sheet+'</details>';
}

function nativeSheetRows(options:string[], multiple=false):string {
  return '<ul class="native-sheet-rows">'+options.map(o=>'<li><span class="native-'+(multiple?'check':'radio')+'" aria-hidden="true"></span><span>'+escapeHtml(o)+'</span></li>').join('')+'</ul>';
}

function renderNativeForm(message:ChatArchiveTranscriptMessage, pt:boolean, hosted:boolean, print=false):string | undefined {
  const content=message.nativeContent;
  if(content?.kind==='form-offer') {
    const form=content.prompt;
    const questions=form.fields.map(f=>'<div class="native-sheet-question"><div class="native-sheet-label">'+escapeHtml(f.label)+'</div>'+nativeSheetRows(f.choices.map(c=>c.title),f.multiple)+'</div>').join('');
    const state=message.formState;
    const status=state==='submitted'?(pt?'Resposta enviada':'Answer submitted'):state==='queued'?(pt?'Resposta em fila':'Answer queued'):state==='failed'?(pt?'Falha no envio':'Delivery failed'):'';
    // In the console an operator answers an incoming form from its own dialog; elsewhere the row opens the questions.
    const fill=!status && hosted && message.direction==='incoming'
      ?'<div class="native-card-actions native-fill"><button type="button" class="archive-form-open native-action">'+NATIVE_FORM_ICON+'<span>'+(pt?'Preencher formulário':'Fill in form')+'</span></button></div>':'';
    return '<section class="native-card">'+nativeCardHead(form.title,form.body,form.footer)
      +fill+nativeSheet(NATIVE_FORM_ICON,pt?'Enviar':'Submit',questions,print,fill?' native-fill-fallback':'')
      +(status?'<div class="native-status">'+escapeHtml(status)+'</div>':'')+'</section>';
  }
  if(content?.kind==='rich-table') return content.tables.map(rows=>'<table><tbody>'+rows.map(row=>'<tr>'+row.cells.map(cell=>row.is_header?'<th scope="col">'+escapeHtml(cell)+'</th>':'<td>'+escapeHtml(cell)+'</td>').join('')+'</tr>').join('')+'</tbody></table>').join('');
  if(content?.kind==='form-response')
    return '<dl class="native-form">'+formAnswerRows(content).map(row=>'<dt>'+escapeHtml(row.label)+'</dt><dd>'+escapeHtml(row.value)+'</dd>').join('')+'</dl>';
  const view=message.objectView;
  if(view?.kind!=='prompt') return undefined;
  const text=view.text||(view.title?undefined:message.text)||undefined;
  const head=nativeCardHead(view.title,text,view.footer);
  if(view.options.includes('form_message'))
    return '<section class="native-card">'+head+'<div class="native-card-actions"><div class="native-action native-action-muted">'+NATIVE_FORM_ICON+'<span>'+(pt?'Detalhes do formulário indisponíveis':'Form details unavailable')+'</span></div></div></section>';
  if(view.controlType==='list')
    return '<section class="native-card">'+head+nativeSheet(NATIVE_LIST_ICON,view.actionLabel||(pt?'Ver opções':'View options'),nativeSheetRows(view.options),print)+'</section>';
  // Older records may hold a button's kind instead of its text (see NATIVE_BUTTON_KINDS): draw the button, not the kind.
  const labels=promptOptionLabels(view.options);
  if(!labels.length&&view.options.includes('single_select'))
    return '<section class="native-card">'+head+nativeSheet(NATIVE_LIST_ICON,view.actionLabel||(pt?'Ver opções':'View options'),'<p class="native-sheet-question native-action-muted">'+(pt?'Opções indisponíveis':'Options unavailable')+'</p>',print)+'</section>';
  const icon=view.controlType==='buttons'||view.controlType==='template'?NATIVE_REPLY_ICON:'';
  const unknown=view.options.length-labels.length;
  const actions=view.options.length?'<div class="native-card-actions">'+labels.map(o=>'<div class="native-action">'+icon+'<span>'+escapeHtml(o)+'</span></div>').join('')
    +'<div class="native-action native-action-muted">'.concat(icon,'<span>',pt?'Texto do botão indisponível':'Button text unavailable','</span></div>').repeat(unknown)+'</div>':'';
  return '<section class="native-card">'+head+actions+'</section>';
}

function renderHtmlMessageBody(
  message: ChatArchiveTranscriptMessage,
  embeddedMedia: Map<string, EmbeddedArchiveMedia>,
  linkedMediaUrlForId: ((mediaId: string) => string) | undefined,
  locale?: 'en' | 'pt-PT',
  offerStickerSend?: boolean,
  operatorForm = false,
  operatorPoll?: OperatorPollCard
): string {
  const form=renderNativeForm(message,locale==='pt-PT',operatorForm);
  const blocks = form ? [form] : message.text
    ? [whatsAppTextHtml(message.text)]
    : message.media.length === 0
      ? [`<span class="message-kind">${escapeHtml(message.typeLabel)}</span>`]
      : [];
  const preview = renderLinkPreview(message);
  if (preview) blocks.unshift(preview);
  if (!form && message.objectView && !(message.objectView.kind === 'interactive_response' && message.text)) {
    blocks.push(renderObjectViewHtml(message, 'defer', { locale, hosted: Boolean(linkedMediaUrlForId), offerStickerSend, operatorPoll }));
  }
  const claimed = claimedArchiveMediaIds(message.objectView);
  for (const media of mediaForMessage(message)) {
    if (claimed.has(media.id)) {
      continue;
    }
    blocks.push(renderHtmlMedia(media, embeddedMedia.get(media.id), linkedMediaUrlForId, locale, message.type));
  }
  return blocks.join('\n');
}

function renderPdfMessage(
  message: ChatArchiveTranscriptMessage,
  embeddedMedia: Map<string, EmbeddedArchiveMedia>,
  avatarAssets: Map<string, string>,
  locale?: ArchiveLocale
): string {
  if (message.reactionEvent) {
    return renderReactionEvent(message, avatarAssets);
  }
  if (message.objectStateEvent) {
    return renderObjectStateEvent(message, avatarAssets);
  }
  const body = renderPdfMessageBody(message, embeddedMedia, locale);
  const article = `<article class="message">
    ${renderSearchMatch(message, locale)}
    <div class="message-head"><span class="author">${escapeHtml(message.author.name)}</span>${archiveTime(message.timestamp, locale)}</div>
    ${renderForwardedLabel(message, locale)}
    ${renderReply(message)}
    <div class="body">${body}</div>
    ${renderReactions(message)}
  </article>`;
  return renderBubbleRow(message.direction, message.author, article, avatarAssets);
}

function renderPdfMessageBody(message: ChatArchiveTranscriptMessage, embeddedMedia: Map<string, EmbeddedArchiveMedia>, locale?:ArchiveLocale): string {
  const form=renderNativeForm(message,locale==='pt-PT',false,true);
  const blocks = form ? [form] : message.text
    ? [`<div class="message-text">${whatsAppTextHtml(message.text)}</div>`]
    : message.media.length === 0
      ? [`<span class="message-kind">${escapeHtml(message.typeLabel)}</span>`]
      : [];
  const preview = renderLinkPreview(message);
  if (preview) blocks.unshift(preview);
  if (!form && message.objectView && !(message.objectView.kind === 'interactive_response' && message.text)) {
    blocks.push(renderObjectViewHtml(message, 'omit'));
  }
  for (const media of mediaForMessage(message)) {
    blocks.push(renderPdfMedia(media, embeddedMedia.get(media.id)));
  }
  return blocks.join('\n');
}

function renderReply(message: ChatArchiveTranscriptMessage, hosted = false): string {
  if (!message.reply) {
    return '';
  }
  const author = message.reply.author?.name ?? 'Original message';
  const linked = hosted && !message.reply.unavailable;
  const tag = linked ? 'button' : 'div';
  const attributes = linked
    ? ` type="button" class="quote quote-link" data-archive-host-action="show-message" data-archive-message-id="${escapeHtml(message.reply.messageId)}"`
    : ' class="quote"';
  return `<${tag}${attributes}>
    <div class="quote-author">${escapeHtml(author)}</div>
    <div class="quote-text">${whatsAppTextHtml(replyText(message.reply), { inline: true, links: false })}</div>
  </${tag}>`;
}

function renderReactionEvent(message: ChatArchiveTranscriptMessage, avatarAssets: Map<string, string>, hosted = false, locale?: ArchiveLocale): string {
  const event = message.reactionEvent;
  if (!event) {
    return '';
  }
  const targetText = event.target.text
    || (event.target.hasMedia ? `Attachment · ${event.target.typeLabel}` : event.target.typeLabel);
  if (hosted) {
    const action = locale === 'pt-PT' ? 'reagiu' : 'reacted';
    const article = `<article class="message"><details>
      <summary class="reaction-event-lead">${escapeHtml(event.emoji)} ${escapeHtml(event.reactor.name)} ${action}</summary>
      ${renderEventTargetQuote(event.target, targetText, true)}
    </details></article>`;
    return renderBubbleRow('system', event.reactor, article, avatarAssets);
  }
  const article = `<article class="message">
    <div class="reaction-event-lead">${escapeHtml(event.reactor.name)} reacted to:</div>
    ${renderEventTargetQuote(event.target, targetText, hosted)}
    <div class="reaction-event-emoji">${escapeHtml(event.emoji)}</div>
  </article>`;
  return renderBubbleRow('system', event.reactor, article, avatarAssets);
}

function renderObjectStateEvent(message: ChatArchiveTranscriptMessage, avatarAssets: Map<string, string>, hosted = false): string {
  const event = message.objectStateEvent;
  if (!event) {
    return '';
  }
  const targetText = event.target.text
    || (event.target.hasMedia ? `Attachment · ${event.target.typeLabel}` : event.target.typeLabel);
  const destinationLabel = objectStateEventDestinationLabel(message);
  const value = objectStateEventValue(message);
  const article = `<article class="message">
    <div class="reaction-event-lead">${escapeHtml(event.actor.name)} ${escapeHtml(objectStateEventAction(message))}:</div>
    ${renderEventTargetQuote(event.target, targetText, hosted)}
    ${destinationLabel ? `<div class="object-event-transition">${escapeHtml(destinationLabel)}</div>` : ''}
    ${value ? `<div class="object-event-value">${escapeHtml(value)}</div>` : ''}
  </article>`;
  return renderBubbleRow('system', event.actor, article, avatarAssets);
}

function renderEventTargetQuote(
  target: NonNullable<ChatArchiveTranscriptMessage['reactionEvent']>['target'],
  text: string,
  hosted: boolean
): string {
  const tag = hosted ? 'button' : 'div';
  const attributes = hosted
    ? ` type="button" class="quote quote-link" data-archive-host-action="show-message" data-archive-message-id="${escapeHtml(target.messageId)}"`
    : ' class="quote"';
  const objectView = renderQuotedObjectView(target.objectView);
  return `<${tag}${attributes}>
      <div class="quote-author">${escapeHtml(target.author.name)}</div>
      <div class="quote-text${objectView ? ' quote-object-text' : ''}">${objectView ? linkify(escapeHtml(text)) : whatsAppTextHtml(text, { inline: true, links: false })}</div>
      ${objectView}
    </${tag}>`;
}

function objectStateEventAction(message: ChatArchiveTranscriptMessage): string {
  switch (message.objectStateEvent?.event.eventKind) {
    case 'POLL_VOTE':
      switch (message.objectStateEvent.pollTransition) {
        case 'changed':
          return 'changed his vote in';
        case 'cleared':
          return 'removed his vote from';
        default:
          return 'voted in';
      }
    case 'EVENT_RESPONSE':
      return 'responded to';
    case 'LIVE_LOCATION':
      return 'updated a live location in';
    case 'MESSAGE_EDIT':
      return 'edited';
    default:
      return 'updated';
  }
}

function objectStateEventDestinationLabel(message: ChatArchiveTranscriptMessage): string | undefined {
  const kind = message.objectStateEvent?.event.eventKind;
  if (kind === 'MESSAGE_EDIT') {
    return 'to:';
  }
  if (kind === 'POLL_VOTE') {
    return message.objectStateEvent?.pollTransition === 'voted'
      ? 'with:'
      : message.objectStateEvent?.pollTransition === 'changed'
        ? 'to:'
        : undefined;
  }
  return undefined;
}

function objectStateEventValue(message: ChatArchiveTranscriptMessage): string | undefined {
  return message.objectStateEvent?.event.eventKind === 'POLL_VOTE'
    && message.objectStateEvent.pollTransition === 'cleared'
    ? undefined
    : message.text;
}

function renderObjectViewText(message: ChatArchiveTranscriptMessage): string {
  const view = message.objectView;
  if (!view) {
    return '';
  }
  return renderObjectViewValueText(view);
}

function renderObjectViewValueText(view: NonNullable<ChatArchiveTranscriptMessage['objectView']>): string {
  switch (view.kind) {
    case 'poll': {
      const options = view.options.map((option) =>
        `\n  ${option.ordinal}. ${option.name} — ${option.voteCount} vote${option.voteCount === 1 ? '' : 's'}`
      ).join('');
      return `\n  Poll snapshot: ${view.totalVoters} voter${view.totalVoters === 1 ? '' : 's'}${options}`;
    }
    case 'event': {
      const rsvp = view.rsvp
        ? `\n  RSVP: ${view.rsvp.going} going · ${view.rsvp.maybe} maybe · ${view.rsvp.notGoing} not going${view.rsvp.extraGuests ? ` · ${view.rsvp.extraGuests} extra guest${view.rsvp.extraGuests === 1 ? '' : 's'}` : ''}`
        : '';
      return `\n  Event: ${view.cancelled ? 'Cancelled · ' : ''}${[
        view.startsAt,
        view.endsAt,
        view.location?.name ?? view.location?.address,
        view.joinLink
      ].filter(Boolean).join(' · ')}${rsvp}`;
    }
    case 'location':
      return `\n  Location: ${locationViewText(view.location)}${view.updatedAt ? ` · Updated ${view.updatedAt}` : ''}`;
    case 'contacts':
      return view.contacts.map((contact) =>
        `\n  Contact: ${contact.displayName ?? 'Unnamed contact'}${contact.phones.length ? ` · ${contact.phones.join(', ')}` : ''}`
      ).join('');
    case 'interactive_response':
      return `\n  Selected: ${view.selectedLabel ?? view.selectedId ?? (view.selectedIndex !== undefined ? String(view.selectedIndex) : 'Unknown')}`;
    case 'sticker_pack':
      return `\n  Sticker pack: ${[view.name, view.publisher, `${view.stickers.length} sticker${view.stickers.length === 1 ? '' : 's'}`].filter(Boolean).join(' · ')}`;
    case 'video_note':
      return '\n  Video note';
    case 'prompt':
      return `\n  ${sentenceCase(view.controlType)}: ${[view.title, view.text, view.footer, view.options.join(', ')].filter(Boolean).join(' · ')}`;
    case 'group_invite':
      return `\n  Group invite: ${[view.groupName, view.caption].filter(Boolean).join(' · ')}`;
    case 'call_log':
      return `\n  ${view.callType === 'video' ? 'Video' : 'Voice'} call${view.outcome ? ` · ${view.outcome}` : ''}${view.durationSeconds ? ` · ${view.durationSeconds}s` : ''}`;
    case 'scheduled_call':
      return `\n  Scheduled call: ${[view.title, view.scheduledAt].filter(Boolean).join(' · ')}`;
    case 'product':
      return `\n  Product: ${[view.title, view.description, view.price].filter(Boolean).join(' · ')}`;
    case 'order':
      return `\n  Order: ${[view.title, view.message, view.itemCount !== undefined ? `${view.itemCount} items` : undefined, view.status, view.price].filter(Boolean).join(' · ')}`;
    case 'unsupported':
      return `\n  Unsupported WhatsApp object: ${view.detectedType}`;
  }
}

function renderQuotedObjectView(view: ChatArchiveObjectView | undefined): string {
  if (!view) {
    return '';
  }
  // A reaction or edit quotes the pack. The full grid and the send control
  // belong on the pack message itself.
  if (view.kind === 'sticker_pack') {
    return renderStickerPackSummaryHtml(view);
  }
  return renderObjectViewValueHtml(view);
}

function renderStickerPackSummaryHtml(
  view: Extract<ChatArchiveObjectView, { kind: 'sticker_pack' }>
): string {
  const count = `${view.stickers.length} sticker${view.stickers.length === 1 ? '' : 's'}`;
  const title = `<div class="object-title">Sticker pack${view.name ? ` · ${escapeHtml(view.name)}` : ''}</div>`;
  const meta = `<div class="meta">${escapeHtml([view.publisher, count].filter(Boolean).join(' · '))}</div>`;
  const description = view.description ? `<div>${escapeHtml(view.description)}</div>` : '';
  return `<section class="object-card">${title}${meta}${description}</section>`;
}

function renderObjectViewHtml(
  message: ChatArchiveTranscriptMessage,
  images: ArchiveCardImageMode = 'defer',
  options: { locale?: 'en' | 'pt-PT' | undefined; hosted?: boolean | undefined; offerStickerSend?: boolean | undefined; operatorPoll?: OperatorPollCard | undefined } = {}
): string {
  const view = message.objectView;
  if (!view) {
    return '';
  }
  if (view.kind === 'sticker_pack') {
    return renderStickerPackHtml(message, view, images, options);
  }
  return renderObjectViewValueHtml(view, images, options.operatorPoll);
}

type ArchiveCardImageMode = 'defer' | 'omit';

function renderObjectViewValueHtml(
  view: Exclude<NonNullable<ChatArchiveTranscriptMessage['objectView']>, { kind: 'sticker_pack' }>,
  images: ArchiveCardImageMode = 'defer',
  operatorPoll?: OperatorPollCard
): string {
  switch (view.kind) {
    case 'poll': {
      const options = view.options.map((option) => {
        const voters = option.voters.map((voter) => voter.displayName ?? voter.wid).join(', ');
        const choice = operatorPoll?.options.get(option.id);
        const attributes = choice ? ` data-archive-poll-option-key="${escapeHtml(option.id)}" data-archive-poll-option-name="${escapeHtml(choice.name)}" data-archive-poll-selected="${choice.selected}" data-archive-poll-option-ordinal="${option.ordinal}"` : '';
        return `<div class="object-option"${attributes}${voters ? ` title="${escapeHtml(voters)}"` : ''}><span>${option.ordinal}. ${escapeHtml(option.name)}</span><strong>${option.voteCount}</strong></div>`;
      }).join('');
      const selectionRule = view.selectableOptionsCount === 1
        ? 'Choose one option'
        : view.selectableOptionsCount > 1
          ? `Choose up to ${view.selectableOptionsCount}`
          : 'Multiple selections allowed';
      const attributes = operatorPoll ? ` data-archive-poll-max="${operatorPoll.maximum}" data-archive-poll-multiple="${operatorPoll.maximum !== 1}" data-archive-poll-closed="${operatorPoll.closed}"` : '';
      return `<section class="object-card"${attributes}>
        <div class="object-title">Poll · ${escapeHtml(view.question)}</div>
        <div class="meta">${escapeHtml(selectionRule)} · ${view.totalVoters} voter${view.totalVoters === 1 ? '' : 's'}${view.endsAt ? ` · Ends ${escapeHtml(view.endsAt)}` : ''}</div>
        ${options}
      </section>`;
    }
    case 'event':
      return `<section class="object-card">
        <div class="object-title">${view.cancelled ? 'Cancelled event' : 'Event'} · ${escapeHtml(view.title)}</div>
        ${view.description ? `<div>${escapeHtml(view.description)}</div>` : ''}
        <div class="meta">${[view.startsAt, view.endsAt].filter(Boolean).map((value) => escapeHtml(value!)).join(' – ')}</div>
        ${view.location ? `<div class="meta">${renderLocationViewHtml(view.location)}</div>` : ''}
        ${view.joinLink ? `<div class="meta"><a href="${escapeHtml(view.joinLink)}">Join event</a></div>` : ''}
        ${view.rsvp ? `<div class="meta">RSVP · ${view.rsvp.going} going · ${view.rsvp.maybe} maybe · ${view.rsvp.notGoing} not going${view.rsvp.extraGuests ? ` · ${view.rsvp.extraGuests} extra guest${view.rsvp.extraGuests === 1 ? '' : 's'}` : ''}</div>` : ''}
      </section>`;
    case 'location':
      return `<section class="object-card">
        <div class="object-title">${view.live ? 'Live location' : 'Location'}</div>
        <div class="meta">${renderLocationViewHtml(view.location)}</div>
        ${view.updatedAt ? `<div class="meta">Updated ${escapeHtml(view.updatedAt)}</div>` : ''}
      </section>`;
    case 'contacts':
      return `<section class="object-card">
        <div class="object-title">Contact${view.contacts.length === 1 ? '' : 's'}</div>
        ${view.contacts.map((contact) => `<div class="object-option"><span>${escapeHtml(contact.displayName ?? 'Unnamed contact')}</span><span>${escapeHtml(contact.phones.join(', '))}</span></div>`).join('')}
      </section>`;
    case 'interactive_response':
      return `<section class="object-card">
        <div class="object-title">${escapeHtml(sentenceCase(view.controlType))} response</div>
        <div>${escapeHtml(view.selectedLabel ?? view.selectedId ?? (view.selectedIndex !== undefined ? String(view.selectedIndex) : 'Unknown selection'))}</div>
      </section>`;
    case 'video_note':
      return `<section class="object-card"><div class="object-title">Video note</div></section>`;
    case 'prompt':
      return `<section class="object-card">
        <div class="object-title">${escapeHtml(sentenceCase(view.controlType))}${view.title ? ` · ${escapeHtml(view.title)}` : ''}</div>
        ${view.text ? `<div>${escapeHtml(view.text)}</div>` : ''}
        ${view.options.map((option) => `<div class="object-option"><span>${escapeHtml(option)}</span></div>`).join('')}
        ${view.footer ? `<div class="meta">${escapeHtml(view.footer)}</div>` : ''}
      </section>`;
    case 'group_invite':
      return `<section class="object-card">
        <div class="object-title">Group invite${view.groupName ? ` · ${escapeHtml(view.groupName)}` : ''}</div>
        ${view.caption ? `<div>${escapeHtml(view.caption)}</div>` : ''}
        ${images === 'defer' && view.thumbnailMediaId ? renderDeferredMedia(cardMedia(view.thumbnailMediaId, 'image/jpeg'), 'image/jpeg', view.groupName ?? 'Group invite', 'visual') : ''}
      </section>`;
    case 'call_log':
      return `<section class="object-card"><div class="object-title">${escapeHtml(view.callType === 'video' ? 'Video call' : 'Voice call')}</div><div class="meta">${escapeHtml([view.outcome, view.durationSeconds ? `${view.durationSeconds}s` : undefined].filter(Boolean).join(' · '))}</div></section>`;
    case 'scheduled_call':
      return `<section class="object-card"><div class="object-title">Scheduled call${view.title ? ` · ${escapeHtml(view.title)}` : ''}</div>${view.scheduledAt ? `<div class="meta">${escapeHtml(view.scheduledAt)}</div>` : ''}</section>`;
    case 'product':
      return `<section class="object-card"><div class="object-title">Product${view.title ? ` · ${escapeHtml(view.title)}` : ''}</div>${view.description ? `<div>${escapeHtml(view.description)}</div>` : ''}${view.price ? `<div class="meta">${escapeHtml(view.price)}</div>` : ''}</section>`;
    case 'order':
      return `<section class="object-card">
        <div class="object-title">Order${view.title ? ` · ${escapeHtml(view.title)}` : ''}</div>
        ${view.message ? `<div>${escapeHtml(view.message)}</div>` : ''}
        <div class="meta">${escapeHtml([view.itemCount !== undefined ? `${view.itemCount} items` : undefined, view.status, view.price].filter(Boolean).join(' · '))}</div>
        ${images === 'defer' && view.thumbnailMediaId ? renderDeferredMedia(cardMedia(view.thumbnailMediaId, 'image/jpeg'), 'image/jpeg', view.title ?? 'Order', 'visual') : ''}
      </section>`;
    case 'unsupported':
      return `<section class="object-card"><div class="object-title">Unsupported WhatsApp object</div><div class="meta">${escapeHtml(view.detectedType)}</div></section>`;
  }
}

function renderStickerPackHtml(
  message: ChatArchiveTranscriptMessage,
  view: Extract<NonNullable<ChatArchiveTranscriptMessage['objectView']>, { kind: 'sticker_pack' }>,
  images: ArchiveCardImageMode,
  options: { locale?: 'en' | 'pt-PT' | undefined; hosted?: boolean | undefined; offerStickerSend?: boolean | undefined } = {}
): string {
  if (images !== 'defer' || view.stickers.length === 0) {
    return renderStickerPackSummaryHtml(view);
  }
  const locale = options.locale;
  const byId = new Map(message.media.map((item) => [item.id, item]));
  const sendable = options.hosted && options.offerStickerSend !== false ? retainedWebpStickerPack({
    messageType: message.type,
    waMsgId: message.id,
    ...(message.payload !== undefined ? { payloadJson: message.payload } : {}),
    media: message.media
  }, new Date()) : undefined;
  const sendableIds = new Set((sendable?.stickers ?? []).map((item) => item.mediaId));
  const name = view.name?.trim() || (locale === 'pt-PT' ? 'Autocolantes' : 'Stickers');
  const visualFor = (id: string, label: string) => {
    const mime = packStickerMime(byId.get(id));
    return renderDeferredMedia(cardMedia(id, mime), mime, label, 'pack');
  };
  const collage = view.stickers.filter((sticker) => sticker.mediaId).slice(0, 4).map((sticker) => (
    visualFor(sticker.mediaId!, sticker.emoji ?? name)
  )).join('');
  const cells = view.stickers.map((sticker) => {
    const label = sticker.emoji ?? name;
    const visual = sticker.mediaId
      ? visualFor(sticker.mediaId, label)
      : `<div class="meta">${escapeHtml(label)}</div>`;
    if (sticker.mediaId && !sticker.lottie && sendableIds.has(sticker.mediaId)) {
      return `<button type="button" class="sticker-choice" aria-pressed="false" data-archive-sticker-id="${escapeHtml(sticker.mediaId)}">${visual}<span class="sticker-choice-mark" aria-hidden="true">✓</span></button>`;
    }
    const badge = sticker.lottie ? 'Lottie' : '';
    return `<figure class="sticker-pack-cell">${visual}${badge ? `<span class="sticker-badge">${escapeHtml(badge)}</span>` : ''}</figure>`;
  }).join('');
  const byline = [view.publisher ? archivedStickerPackCreatedByLabel(locale, view.publisher) : '', packByteLabel(message, view)]
    .filter(Boolean).join(' · ');
  const packLabel = archivedStickerPackActionLabel(locale);
  const send = sendable
    ? `<button type="button" class="sticker-pack-send" data-archive-host-action="send-sticker-pack" data-archive-message-id="${escapeHtml(message.id)}" data-archive-pack-label="${escapeHtml(packLabel)}" data-archive-selected-label="${escapeHtml(archivedStickerPackSelectedLabel(locale))}">${escapeHtml(packLabel)}</button>`
    : '';
  return `<details class="sticker-pack">
    <summary class="sticker-pack-summary">
      <span class="sticker-pack-collage">${collage}</span>
      <span class="sticker-pack-name">${escapeHtml(name)}</span>
      <span class="sticker-pack-count">${escapeHtml(archivedStickerPackCountLabel(locale, view.stickers.length))}</span>
      ${archiveClock(message.timestamp)}
      <span class="sticker-pack-view">${escapeHtml(archivedStickerPackViewLabel(locale))}</span>
    </summary>
    <div class="sticker-pack-sheet">
      <div class="sticker-pack-sheet-bar">
        <button type="button" class="sticker-pack-close" aria-label="${escapeHtml(archivedStickerPackCloseLabel(locale))}">×</button>
        <div class="sticker-pack-sheet-title">
          <div class="sticker-pack-name">${escapeHtml(name)}</div>
          ${byline ? `<div class="sticker-pack-by">${escapeHtml(byline)}</div>` : ''}
          ${view.description ? `<div class="sticker-pack-by">${escapeHtml(view.description)}</div>` : ''}
        </div>
      </div>
      ${cells ? `<div class="sticker-pack-grid">${cells}</div>` : ''}
      ${send}
    </div>
  </details>`;
}

function packStickerMime(media: ChatArchiveMediaSummary | undefined): string {
  const mime = normalizedArchiveMediaMimeType(media?.mimeType);
  return mime.startsWith('video/') && isSafeInlineArchiveMediaMimeType(mime) ? mime : 'image/webp';
}

function packByteLabel(
  message: ChatArchiveTranscriptMessage,
  view: Extract<NonNullable<ChatArchiveTranscriptMessage['objectView']>, { kind: 'sticker_pack' }>
): string {
  const seen = new Set<string>();
  let total = 0;
  for (const sticker of view.stickers) {
    if (!sticker.mediaId || seen.has(sticker.mediaId)) continue;
    seen.add(sticker.mediaId);
    const size = message.media.find((item) => item.id === sticker.mediaId)?.sizeBytes;
    if (size && size > 0) total += size;
  }
  if (total < 1) return '';
  if (total < 1024) return `${total} B`;
  if (total < 1024 * 1024) return `${Math.round(total / 1024)} KB`;
  const megabytes = total / (1024 * 1024);
  const rounded = megabytes >= 10 ? String(Math.round(megabytes)) : String(Math.round(megabytes * 10) / 10);
  return `${rounded} MB`;
}

function cardMedia(id: string, mimeType: string): ChatArchiveMediaSummary {
  return {
    id,
    mimeType,
    retentionClass: 'INDEFINITE',
    storedAt: new Date(0),
    hasBinary: true
  };
}

function claimedArchiveMediaIds(view: ChatArchiveTranscriptMessage['objectView']): Set<string> {
  const ids = new Set<string>();
  if (!view) {
    return ids;
  }
  if (view.kind === 'sticker_pack') {
    if (view.thumbnailMediaId) {
      ids.add(view.thumbnailMediaId);
    }
    for (const sticker of view.stickers) {
      if (sticker.mediaId) {
        ids.add(sticker.mediaId);
      }
    }
  }
  if ((view.kind === 'group_invite' || view.kind === 'order') && view.thumbnailMediaId) {
    ids.add(view.thumbnailMediaId);
  }
  return ids;
}

function renderLocationViewHtml(location: ChatArchiveLocationSummary): string {
  const label = locationViewText(location);
  const link = location.mapUrl ?? location.url;
  return link
    ? `<a href="${escapeHtml(link)}">${escapeHtml(label)}</a>`
    : escapeHtml(label);
}

function locationViewText(location: ChatArchiveLocationSummary): string {
  const latitude = typeof location.latitude === 'number' ? location.latitude : undefined;
  const longitude = typeof location.longitude === 'number' ? location.longitude : undefined;
  return [
    typeof location.name === 'string' ? location.name : undefined,
    typeof location.address === 'string' ? location.address : undefined,
    latitude !== undefined && longitude !== undefined ? `${latitude}, ${longitude}` : undefined,
    typeof location.url === 'string' ? location.url : undefined
  ].filter(Boolean).join(' · ') || 'Location details unavailable';
}

function renderBubbleRow(
  direction: ChatArchiveTranscriptMessage['direction'],
  author: ChatArchiveTranscriptIdentity,
  article: string,
  avatarAssets: Map<string, string>
): string {
  const avatar = renderAvatar(author, avatarAssets);
  const content = direction === 'outgoing' ? `${article}${avatar}` : `${avatar}${article}`;
  return `<div class="message-row ${direction}">${content}</div>`;
}

function renderAvatar(identity: ChatArchiveTranscriptIdentity, avatarAssets: Map<string, string>): string {
  const avatarClass = identity.avatarDataUrl ? avatarAssets.get(identity.avatarDataUrl) : undefined;
  const initial = Array.from(identity.name.trim())[0]?.toLocaleUpperCase() ?? '?';
  const live = identity.avatarIdentityId ? ` data-archive-avatar-key="${archiveAvatarToken(identity.avatarIdentityId)}" data-archive-avatar-initial="${escapeHtml(initial)}"` : '';
  if (avatarClass) {
    return `<span class="avatar avatar-image ${avatarClass}"${live} role="img" aria-label="${escapeHtml(`${identity.name} profile picture`)}"></span>`;
  }
  return `<span class="avatar avatar-fallback"${live} aria-label="${escapeHtml(identity.name)}">${escapeHtml(initial)}</span>`;
}

function collectAvatarAssets(messages: ChatArchiveTranscriptMessage[]): Map<string, string> {
  const urls = uniqueStrings(messages.flatMap((message) => [
    message.author.avatarDataUrl,
    message.reactionEvent?.reactor.avatarDataUrl,
    message.objectStateEvent?.actor.avatarDataUrl
  ].filter((value): value is string => Boolean(value))));
  const assets = new Map<string, string>();
  let embeddedCharacters = 0;
  for (const url of urls) {
    if (!ARCHIVE_AVATAR_DATA_URL.test(url) || embeddedCharacters + url.length > MAX_EMBEDDED_AVATAR_DATA_URL_CHARS) {
      continue;
    }
    embeddedCharacters += url.length;
    const digest = createHash('sha256').update(url).digest('hex');
    assets.set(url, `archive-avatar-${digest}`);
  }
  return assets;
}

function renderAvatarAssetCss(assets: Map<string, string>): string {
  return [...assets.entries()]
    .map(([url, className]) => `.${className} { background-image: url("${url}"); }`)
    .join('\n    ');
}

function replyText(reply: NonNullable<ChatArchiveTranscriptMessage['reply']>): string {
  if (reply.text) {
    return reply.text;
  }
  if (reply.hasMedia) {
    return reply.typeLabel ? `Attachment · ${sentenceCase(reply.typeLabel)}` : 'Attachment';
  }
  if (reply.typeLabel && !reply.unavailable) {
    return reply.typeLabel;
  }
  return 'Original message unavailable';
}

function renderReactions(message: ChatArchiveTranscriptMessage, ownReaction?: string): string {
  if (message.reactions.length === 0) {
    return '';
  }
  const chips = message.reactions.map((reaction) => {
    const reactors = reaction.reactors.map(identityName).join(', ');
    return `<span class="reaction"${ownReaction === reaction.emoji ? ' data-archive-own-reaction="true"' : ''} title="${escapeHtml(reactors)}"><span class="reaction-emoji">${escapeHtml(reaction.emoji)}</span> ${reaction.reactors.length}</span>`;
  });
  return `<div class="reactions">${chips.join('')}</div>`;
}

function identityName(identity: ChatArchiveTranscriptIdentity): string {
  return identity.name;
}

function sentenceCase(value: string): string {
  const characters = Array.from(value);
  return characters.length > 0
    ? `${characters[0]?.toLocaleUpperCase() ?? ''}${characters.slice(1).join('')}`
    : value;
}

type ArchiveMediaFrame = 'visual' | 'sticker' | 'pack';
type ArchiveMediaBadge = 'image' | 'video' | 'document-image' | 'document-video';

function archiveMediaFrame(messageType: string | undefined): ArchiveMediaFrame {
  return messageType === 'sticker' ? 'sticker' : 'visual';
}

function archiveMediaBadge(messageType: string | undefined, mime: string): ArchiveMediaBadge | undefined {
  if (messageType === 'sticker') return undefined;
  if (mime.startsWith('image/')) return messageType === 'document' ? 'document-image' : 'image';
  if (mime.startsWith('video/')) return messageType === 'document' ? 'document-video' : 'video';
  return undefined;
}

function archiveKindBadge(kind: ArchiveMediaBadge | undefined): string {
  if (!kind) return '';
  const picture = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M5 5h14a1 1 0 0 1 1 1v12a1 1 0 0 1-1 1H5a1 1 0 0 1-1-1V6a1 1 0 0 1 1-1zm1 2v8.2l3.2-3.2 2.3 2.3 3-3.6L18 15.2V7H6zm3.2 1.6a1.4 1.4 0 1 0 0 2.8 1.4 1.4 0 0 0 0-2.8z"/></svg>';
  const play = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M9 7.5v9l8-4.5-8-4.5z"/></svg>';
  const page = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M7 3h7l5 5v13a1 1 0 0 1-1 1H7a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zm6 1.5V9h4.5L13 4.5zM8 12h8v1.4H8V12zm0 3h8v1.4H8V15z"/></svg>';
  const pagePlay = '<svg viewBox="0 0 24 24" aria-hidden="true"><path fill="currentColor" d="M6 3h6l4 4v6.1A6 6 0 0 0 11 21H6a1 1 0 0 1-1-1V4a1 1 0 0 1 1-1zm5 1.5V8h3.5L11 4.5z"/><path fill="currentColor" d="M16 13.2a4.2 4.2 0 1 1 0 8.4 4.2 4.2 0 0 1 0-8.4zm-1.1 2.2v3.9l3.3-1.95-3.3-1.95z"/></svg>';
  const glyph = kind === 'video' ? play : kind === 'document-image' ? page : kind === 'document-video' ? pagePlay : picture;
  const title = kind === 'video' ? 'Video' : kind === 'document-image' ? 'Document image' : kind === 'document-video' ? 'Document video' : 'Image';
  return `<span class="archive-kind-badge" data-archive-badge="${kind}" title="${title}">${glyph}</span>`;
}

function renderHtmlMedia(
  media: ChatArchiveMediaSummary,
  embedded: EmbeddedArchiveMedia | undefined,
  linkedMediaUrlForId: ((mediaId: string) => string) | undefined,
  locale?: 'en' | 'pt-PT',
  messageType?: string
): string {
  const label = mediaDisplayName(media);
  const source = embedded?.dataUrl ?? (media.hasBinary ? linkedMediaUrlForId?.(media.id) : undefined);
  const mimeType = normalizedArchiveMediaMimeType(embedded?.mimeType ?? media.mimeType);
  const anchorId = archiveMediaAnchorId(media.id);
  const frame = archiveMediaFrame(messageType);
  const badge = archiveMediaBadge(messageType, mimeType);
  if (source?.startsWith('archive-deferred:')) {
    if (isSafeInlineArchiveMediaMimeType(mimeType)) {
      return `<div id="${escapeHtml(anchorId)}">${renderDeferredMedia(media, mimeType, label, frame, badge)}</div>`;
    }
    const text = archiveCopy[locale === 'pt-PT' ? 'pt' : 'en'];
    return `<div class="meta" id="${escapeHtml(anchorId)}"><div>${escapeHtml(label)}</div>
      <button type="button" class="media-download-link" data-archive-host-action="download-media" data-archive-media-id="${escapeHtml(media.id)}">${text.download}</button></div>`;
  }
  if (!source) {
    const availability = media.hasBinary
      ? 'Attachment retained; omitted from this export to keep it a manageable size.'
      : 'Attachment not retained.';
    return `<div class="meta" id="${escapeHtml(anchorId)}">${escapeHtml(label)}<div>${escapeHtml(availability)}</div></div>`;
  }
  if (isSafeInlineArchiveMediaMimeType(mimeType) && mimeType.startsWith('image/')) {
    const enlarge = frame === 'sticker' ? '' : ' data-archive-enlarge="image"';
    const figure = frame === 'sticker' ? 'archive-sticker' : 'archive-visual';
    return `<figure class="${figure}" id="${escapeHtml(anchorId)}">${frame === 'sticker' ? '' : archiveKindBadge(badge)}
      <img${enlarge} loading="lazy" decoding="async" src="${escapeHtml(source)}" alt="${escapeHtml(label)}">
    </figure>`;
  }
  if (isSafeInlineArchiveMediaMimeType(mimeType) && mimeType.startsWith('video/')) {
    return `<figure class="archive-visual" id="${escapeHtml(anchorId)}">${archiveKindBadge(badge)}
      <video controls preload="none" src="${escapeHtml(source)}"></video>
    </figure>`;
  }
  if (isSafeInlineArchiveMediaMimeType(mimeType) && mimeType.startsWith('audio/')) {
    return `<figure class="media-preview" id="${escapeHtml(anchorId)}">
      <audio controls preload="none" src="${escapeHtml(source)}"></audio>
    </figure>`;
  }
  const downloadName = safeMediaFilename(media.filename ?? embedded?.filename) ?? 'attachment';
  return `<div class="meta" id="${escapeHtml(anchorId)}"><a href="${escapeHtml(source)}" download="${escapeHtml(downloadName)}">Download ${escapeHtml(label)}</a></div>`;
}

function renderPdfMedia(media: ChatArchiveMediaSummary, embedded: EmbeddedArchiveMedia | undefined): string {
  const label = mediaDisplayName(media);
  if (embedded?.mimeType.startsWith('image/')) {
    return `<figure class="media-preview">
      <img src="${escapeHtml(embedded.dataUrl)}" alt="${escapeHtml(label)}">
    </figure>`;
  }
  const retained = media.hasBinary
    ? 'Attachment retained; open the HTML archive to access it.'
    : 'Attachment not retained.';
  return `<div class="media-note">${escapeHtml(label)}<div>${escapeHtml(retained)}</div></div>`;
}

function renderHtmlMediaItem(
  entry: ChatArchiveMediaItem,
  messagePage: ReadonlyMap<ChatArchiveTranscriptMessage, number>,
  timelineIndex: ReadonlyMap<ChatArchiveTranscriptMessage, number>,
  embeddedMedia: ReadonlyMap<string, EmbeddedArchiveMedia>,
  linkedMediaUrlForId: ((mediaId: string) => string) | undefined,
  locale?: 'en' | 'pt-PT',
  mediaBrowser = false
): string {
  const text = archiveCopy[locale === 'pt-PT' ? 'pt' : 'en'];
  const page = messagePage.get(entry.message) ?? 1;
  const entryIndex = timelineIndex.get(entry.message) ?? 0;
  const asset = embeddedMedia.get(entry.media.id);
  const hasSource = Boolean(asset?.dataUrl || (entry.media.hasBinary && linkedMediaUrlForId));
  const mime = normalizedArchiveMediaMimeType(asset?.mimeType ?? entry.media.mimeType);
  const anchor = escapeHtml(archiveMediaAnchorId(entry.media.id));
  const label = escapeHtml(mediaDisplayName(entry.media));
  // Reuse the message's asset URL at runtime instead of embedding every binary twice.
  const deferred = linkedMediaUrlForId?.(entry.media.id).startsWith('archive-deferred:') === true;
  const frame = archiveMediaFrame(entry.message.type);
  const badge = archiveMediaBadge(entry.message.type, mime);
  const preview = deferred && entry.media.hasBinary
    ? isSafeInlineArchiveMediaMimeType(mime)
      ? renderDeferredMedia(entry.media, mime, mediaDisplayName(entry.media), frame, badge)
      : `<div class="media-grid-unavailable">${label}</div>`
    : hasSource && isSafeInlineArchiveMediaMimeType(mime)
    ? mime.startsWith('image/')
      ? frame === 'sticker'
        ? `<figure class="archive-sticker"><img data-archive-preview-for="${anchor}" loading="lazy" decoding="async" alt="${label}"></figure>`
        : `<figure class="archive-visual">${archiveKindBadge(badge)}<img data-archive-enlarge="image" data-archive-preview-for="${anchor}" loading="lazy" decoding="async" alt="${label}"></figure>`
      : mime.startsWith('video/')
        ? `<figure class="archive-visual">${archiveKindBadge(badge)}<video data-archive-preview-for="${anchor}" controls preload="none" aria-label="${label}"></video></figure>`
        : mime.startsWith('audio/')
          ? `<audio data-archive-preview-for="${anchor}" controls preload="none" aria-label="${label}"></audio>`
          : ''
    : `<div class="media-grid-unavailable">${escapeHtml(mediaAvailabilityText(entry.media, locale, text.previewUnavailable, text.notRetained))}</div>`;
  const showMessage = mediaBrowser || deferred
    ? `<button type="button" class="media-conversation-link" data-archive-entry="${entryIndex}" data-archive-host-action="show-message" data-archive-message-id="${escapeHtml(entry.message.id)}">${text.goToMessage}</button>`
    : `<a class="media-conversation-link" href="#archive-view-message-newest-page-${page}" data-archive-page="${page}" data-archive-entry="${entryIndex}">${text.showMessages} · ${text.page} ${page}</a>`;
  const download = (mediaBrowser || deferred) && entry.media.hasBinary
    ? `<button type="button" class="media-download-link" data-archive-host-action="download-media" data-archive-media-id="${escapeHtml(entry.media.id)}">${text.download}</button>`
    : '';
  return `<article class="media-item">
    ${preview}
    <div class="message-head"><span class="author">${escapeHtml(entry.message.author.name)}</span>${archiveTime(entry.message.timestamp, locale)}</div>
    <div>${escapeHtml(mediaDisplayName(entry.media))}</div>
    <div class="media-actions">${showMessage}${download}</div>
    ${entry.message.text ? `<div class="meta">${text.caption}: <span data-archive-media-caption>${whatsAppTextHtml(entry.message.text, { inline: true })}</span></div>` : ''}
  </article>`;
}

function renderDeferredMedia(
  media: ChatArchiveMediaSummary,
  mime: string,
  label: string,
  frame: ArchiveMediaFrame = 'visual',
  badge?: ArchiveMediaBadge
): string {
  if (!isSafeInlineArchiveMediaMimeType(mime)) return '';
  const attributes = `data-archive-media-id="${escapeHtml(media.id)}" data-archive-media-type="${escapeHtml(mime)}"`;
  const escapedLabel = escapeHtml(label);
  if (mime.startsWith('image/')) {
    if (frame === 'pack') return `<img ${attributes} loading="lazy" decoding="async" alt="${escapedLabel}">`;
    if (frame === 'sticker') return `<figure class="archive-sticker"><img ${attributes} loading="lazy" decoding="async" alt="${escapedLabel}"></figure>`;
    return `<figure class="archive-visual">${archiveKindBadge(badge)}<img ${attributes} data-archive-enlarge="image" loading="lazy" decoding="async" alt="${escapedLabel}"></figure>`;
  }
  if (mime.startsWith('video/') && frame === 'pack') {
    return `<video class="sticker-video" ${attributes} autoplay loop muted playsinline preload="none" aria-label="${escapedLabel}"></video>`;
  }
  const tag = mime.startsWith('video/') ? 'video' : 'audio';
  if (tag === 'video' && frame === 'visual') {
    return `<figure class="archive-visual">${archiveKindBadge(badge)}<button type="button" class="media-load-button" data-archive-load-media="${escapeHtml(media.id)}" aria-label="${escapedLabel}">▶ ${escapedLabel}</button><video ${attributes} controls preload="none" hidden></video></figure>`;
  }
  return `<figure class="media-preview"><button type="button" class="media-load-button" data-archive-load-media="${escapeHtml(media.id)}" aria-label="${escapedLabel}">▶ ${escapedLabel}</button><${tag} ${attributes} controls preload="none" hidden></${tag}></figure>`;
}

function mediaAvailabilityText(media: ChatArchiveMediaSummary, locale: 'en' | 'pt-PT' | undefined,
  previewUnavailable: string, notRetained: string): string {
  if (media.hasBinary) return previewUnavailable;
  const portuguese = locale === 'pt-PT';
  switch (media.availability) {
    case 'oversized': return portuguese ? 'Anexo demasiado grande para ser guardado' : 'Attachment too large to retain';
    case 'expired': return portuguese ? 'Anexo expirado pela política de retenção' : 'Attachment expired under the retention policy';
    case 'capture_missing': return portuguese ? 'O WhatsApp indicou multimédia, mas o anexo não foi capturado' : 'WhatsApp reported media, but the attachment was not captured';
    case 'unavailable': return portuguese ? 'Anexo indisponível' : 'Attachment unavailable';
    default: return notRetained;
  }
}

function archiveMediaAnchorId(mediaId: string): string {
  return `archive-media-${encodeURIComponent(mediaId)}`;
}

interface ChatArchiveMediaItem {
  message: ChatArchiveTranscriptMessage;
  media: ChatArchiveMediaSummary;
}

function collectMediaItems(messages: ChatArchiveTranscriptMessage[]): ChatArchiveMediaItem[] {
  return messages.flatMap((message) => {
    const claimed = claimedArchiveMediaIds(message.objectView);
    return mediaForMessage(message)
      .filter((media) => !claimed.has(media.id))
      .map((media) => ({ message, media }));
  });
}

function mediaForMessage(message: Pick<ChatArchiveSearchResult, 'media'> | Pick<ChatArchiveTranscriptMessage, 'media'>): ChatArchiveMediaSummary[] {
  return message.media ?? [];
}

function mediaDisplayName(media: ChatArchiveMediaSummary): string {
  return safeMediaFilename(media.filename) ?? mediaTypeLabel(media.mimeType);
}

function safeMediaFilename(filename: string | null | undefined): string | undefined {
  const normalized = filename?.trim();
  if (!normalized || normalized.toLowerCase().endsWith('.bin')) {
    return undefined;
  }
  return normalized;
}

function mediaTypeLabel(mimeType: string | null | undefined): string {
  const category = mimeType?.split('/', 1)[0]?.toLowerCase();
  switch (category) {
    case 'image': return 'Image';
    case 'video': return 'Video';
    case 'audio': return 'Audio';
    case 'text': return 'Text attachment';
    default: return 'Attachment';
  }
}

function groupMessagesByDay(messages: ChatArchiveTranscriptMessage[]): Array<[string, ChatArchiveTranscriptMessage[]]> {
  const days = new Map<string, ChatArchiveTranscriptMessage[]>();
  for (const message of messages) {
    const day = message.timestamp.toISOString().slice(0, 10);
    days.set(day, [...(days.get(day) ?? []), message]);
  }
  return [...days.entries()];
}

function mimeTypeForFormat(format: ChatArchiveExportFormat): string {
  switch (format) {
    case 'html': return 'text/html; charset=utf-8';
    case 'txt': return 'text/plain; charset=utf-8';
    case 'json': return 'application/json; charset=utf-8';
    case 'pdf': return 'application/pdf';
  }
}

async function renderPdfWithPuppeteer(html: string): Promise<Buffer> {
  return pdfRenderLimiter.run(() => renderPdfWithPuppeteerUnbounded(html));
}

async function renderPdfWithPuppeteerUnbounded(html: string): Promise<Buffer> {
  const launchOptions: Parameters<typeof puppeteer.launch>[0] = {
    headless: true,
    args: archivePdfPuppeteerArgs()
  };
  if (process.env.PUPPETEER_EXECUTABLE_PATH) {
    launchOptions.executablePath = process.env.PUPPETEER_EXECUTABLE_PATH;
  }

  const browser = await puppeteer.launch(launchOptions);
  let page: Awaited<ReturnType<typeof browser.newPage>> | undefined;
  try {
    page = await browser.newPage();
    page.setDefaultTimeout(30_000);
    await page.emulateMediaType('print');
    await page.setContent(html, { waitUntil: 'load', timeout: 30_000 });
    const pdf = await page.pdf({
      width: '108mm',
      height: '192mm',
      printBackground: true,
      preferCSSPageSize: true,
      margin: { top: 0, right: 0, bottom: 0, left: 0 }
    });
    return Buffer.from(pdf);
  } finally {
    if (page) {
      await page.close().catch(() => undefined);
    }
    await browser.close().catch(() => undefined);
  }
}

function archivePdfPuppeteerArgs(): string[] {
  const configured = process.env.PUPPETEER_ARGS?.split(',')
    .map((arg) => arg.trim())
    .filter(Boolean);
  const base = configured && configured.length > 0
    ? configured
    : ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'];
  // Chromium 151 exits during GPU process startup in the production bot
  // container unless PDF rendering uses a single browser process.
  return [...new Set([...base, '--no-zygote', '--single-process'])];
}

function pdfRenderConcurrency(): number {
  const raw = Number(process.env.CHAT_ARCHIVE_PDF_RENDER_CONCURRENCY);
  if (!Number.isFinite(raw) || raw <= 0) {
    return DEFAULT_PDF_RENDER_CONCURRENCY;
  }
  return Math.min(Math.trunc(raw), MAX_PDF_RENDER_CONCURRENCY);
}

class AsyncSemaphore {
  private active = 0;
  private readonly waiters: Array<() => void> = [];

  constructor(private readonly capacity: number) {}

  async run<T>(task: () => Promise<T>): Promise<T> {
    await this.acquire();
    try {
      return await task();
    } finally {
      this.release();
    }
  }

  private async acquire(): Promise<void> {
    if (this.active < this.capacity) {
      this.active += 1;
      return;
    }
    await new Promise<void>((resolve) => this.waiters.push(resolve));
    this.active += 1;
  }

  private release(): void {
    this.active = Math.max(0, this.active - 1);
    this.waiters.shift()?.();
  }
}

const pdfRenderLimiter = new AsyncSemaphore(pdfRenderConcurrency());

function safeFilename(value: string): string {
  const normalized = value.trim().toLowerCase().replace(/[^a-z0-9._-]+/g, '-').replace(/^-+|-+$/g, '');
  return normalized || 'chat';
}

interface EmbeddedArchiveMedia {
  filename?: string | undefined;
  mimeType: string;
  dataUrl: string;
}

function dataUrl(mimeType: string, buffer: Buffer): string {
  return `data:${mimeType};base64,${buffer.toString('base64')}`;
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function escapeHtml(value: unknown): string {
  return String(value ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** Links URLs in already-escaped text (object cards); message text goes through whatsAppTextHtml. */
function linkify(escaped: string): string {
  return escaped.replace(/\bhttps?:\/\/[^\s<]+/gi, (url) =>
    `<a href="${url}" target="_blank" rel="noreferrer">${url}</a>`
  );
}
