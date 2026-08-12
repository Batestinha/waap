import {
  type ChatArchiveMediaSummary,
  type ChatArchivePolicy,
  type ChatArchiveSearchResult,
  type ChatArchiveService
} from './chatArchiveService';
import { ChatArchiveAccessService } from './chatArchiveAccessService';
import {
  buildChatArchiveTranscript,
  type ChatArchiveTranscriptIdentity,
  type ChatArchiveTranscriptMessage
} from './chatArchiveTranscript';
import type { ChatArchiveLocationSummary } from './chatArchiveObjectView';
import { isChatArchiveRowVisible } from './chatArchiveVisibility';
import {
  CHAT_ARCHIVE_HTML_ENHANCEMENT_SCRIPT,
  chatArchiveHtmlContentSecurityPolicy
} from './chatArchiveHtmlEnhancement';
import puppeteer from 'puppeteer';

export type ChatArchiveExportFormat = 'html' | 'txt' | 'json' | 'pdf';
export type ChatArchiveExportOverflowStrategy = 'reject' | 'truncate_oldest' | 'truncate_newest';
export type ChatArchiveExportCompleteness = 'complete' | 'partial';
export type ChatArchivePdfRenderer = (html: string) => Promise<Buffer>;
const DEFAULT_PDF_RENDER_CONCURRENCY = 1;
const MAX_PDF_RENDER_CONCURRENCY = 4;
const DEFAULT_EMBEDDED_MEDIA_MAX_BYTES = 48 * 1024 * 1024;
const MAX_EMBEDDED_AVATAR_DATA_URL_CHARS = 2 * 1024 * 1024;
const ESTIMATED_ARCHIVE_DOCUMENT_STRUCTURAL_CHARACTERS = 64 * 1024;
export const DEFAULT_CHAT_ARCHIVE_EXPORT_MAX_MESSAGES = 20_000;
export const MAX_CHAT_ARCHIVE_EXPORT_MESSAGES = 20_000;
export const MAX_CHAT_ARCHIVE_EXPORT_ESTIMATED_RENDER_CHARACTERS = 128 * 1024 * 1024;
export const DEFAULT_CHAT_ARCHIVE_HTML_TIMELINE_ENTRIES_PER_PART = 500;
export const MAX_CHAT_ARCHIVE_HTML_TIMELINE_ENTRIES_PER_PART = 2_000;
export const DEFAULT_CHAT_ARCHIVE_HTML_TIMELINE_ENTRIES_PER_PAGE = 50;
export const MAX_CHAT_ARCHIVE_HTML_SET_ESTIMATED_RENDER_CHARACTERS = 256 * 1024 * 1024;
export const MAX_CHAT_ARCHIVE_HTML_SET_BUFFER_BYTES = 256 * 1024 * 1024;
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
  actorWid: string;
  chatId: string;
  policy?: ChatArchivePolicy | undefined;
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
   * `truncate_oldest` keeps the newest messages; `truncate_newest` keeps the oldest.
   * The default is `reject`, which never silently creates a partial export.
   */
  overflowStrategy?: ChatArchiveExportOverflowStrategy | undefined;
  maxEmbeddedMediaBytes?: number | undefined;
  linkedMediaUrlForId?: ((mediaId: string) => string) | undefined;
  /**
   * Maximum rich-transcript timeline entries per self-contained HTML document
   * returned by `exportChatSet`. Primary messages, reactions, and object-state
   * events each consume one entry. Multipart documents are numbered newest range
   * first, while entries within each document retain chronological metadata. This
   * does not raise the 20,000-primary-message synchronous export ceiling.
   */
  maxTimelineEntriesPerPart?: number | undefined;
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
  filename: string;
  mimeType: string;
  buffer: Buffer;
  messageCount: number;
  messageTypeCounts?: Record<string, number> | undefined;
  placeholderMessageTypeCounts?: Record<string, number> | undefined;
  chatTitle: string;
  format: ChatArchiveExportFormat;
  /** Present on documents produced by ChatArchiveExportService. Optional for legacy adapters. */
  coverage?: ChatArchiveExportCoverage | undefined;
  /** Present on documents produced by `exportChatSet` when the format is HTML. */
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

export class ChatArchiveExportTooLargeError extends Error {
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
  return error instanceof ChatArchiveExportTooLargeError;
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

export class ChatArchiveExportService {
  constructor(
    private readonly archive: ChatArchiveService,
    private readonly access: ChatArchiveAccessService,
    private readonly pdfRenderer: ChatArchivePdfRenderer = renderPdfWithPuppeteer
  ) {}

  async exportChat(input: ChatArchiveExportInput): Promise<ChatArchiveExportDocument> {
    const prepared = await this.prepareChatExport(input, { enforceWholeDocumentRenderLimit: true });
    return this.renderPreparedDocument({
      renderInput: prepared.renderInput,
      transcriptWithoutAvatars: prepared.transcriptWithoutAvatars,
      avatarDataUrls: prepared.avatarDataUrls,
      primaryMessages: prepared.includedMessages,
      filename: prepared.filename,
      maxBytes: input.maxBytes
    });
  }

  async exportChatSet(input: ChatArchiveExportInput): Promise<ChatArchiveExportDocumentSet> {
    const format = input.format ?? 'pdf';
    if (format !== 'html') {
      const document = await this.exportChat(input);
      return documentSetForSingleDocument(document);
    }

    const maxTimelineEntriesPerPart = normalizedHtmlTimelineEntriesPerPart(
      input.maxTimelineEntriesPerPart
    );
    const prepared = await this.prepareChatExport(input, {
      enforceWholeDocumentRenderLimit: false,
      htmlSet: { maxTimelineEntriesPerPart }
    });
    const transcriptParts = splitTranscriptIntoParts(
      prepared.renderInput.messages,
      prepared.transcriptWithoutAvatars,
      maxTimelineEntriesPerPart
    );
    const primaryMessagesById = new Map(
      prepared.includedMessages.map((message) => [message.waMsgId, message] as const)
    );
    let documents: ChatArchiveExportDocument[] = [];

    // A configured entry count is the normal boundary. If a particular part is
    // still too large for the renderer or transport limit, bisect only that
    // contiguous timeline range and rebuild the final numbering. A single
    // unsplittable entry retains the existing typed error.
    while (documents.length === 0) {
      const partCount = transcriptParts.length;
      assertChatArchiveHtmlSetPartCount({
        filename: prepared.filename,
        chatTitle: prepared.renderInput.chatTitle,
        messageCount: prepared.includedMessages.length,
        timelineEntryCount: prepared.renderInput.messages.length,
        partCount
      });
      const filenames = transcriptParts.map((_part, index) => partFilename(
        prepared.filename,
        index + 1,
        partCount
      ));
      const candidateDocuments: ChatArchiveExportDocument[] = [];
      let candidateBufferBytes = 0;
      let splitPartIndex: number | undefined;

      for (const [index, transcriptPart] of transcriptParts.entries()) {
        const primaryMessages = primaryMessagesForTranscriptPart(
          transcriptPart.messages,
          primaryMessagesById
        );
        const firstTimelineEntry = transcriptPart.messages[0];
        const lastTimelineEntry = transcriptPart.messages.at(-1);
        const part: ChatArchiveExportDocumentPart = {
          partNumber: index + 1,
          partCount,
          firstMessageAt: firstTimelineEntry?.timestamp ?? null,
          lastMessageAt: lastTimelineEntry?.timestamp ?? null
        };
        const filename = filenames[index]!;
        const embeddedMedia = embeddedMediaForTranscriptPart(
          transcriptPart.messages,
          prepared.renderInput.embeddedMedia
        );
        const renderInput: ArchiveRenderInput = {
          ...prepared.renderInput,
          messageCount: primaryMessages.length,
          messages: transcriptPart.messages,
          embeddedMedia,
          part: {
            ...part,
            primaryMessageCount: primaryMessages.length,
            timelineEntryCount: transcriptPart.messages.length,
            previousFilename: filenames[index - 1] ?? null,
            nextFilename: filenames[index + 1] ?? null
          }
        };
        let candidateDocument: ChatArchiveExportDocument;
        try {
          candidateDocument = await this.renderPreparedDocument({
            renderInput,
            transcriptWithoutAvatars: transcriptPart.messagesWithoutAvatars,
            avatarDataUrls: avatarDataUrlsForTranscriptPart(transcriptPart.messages),
            primaryMessages,
            filename,
            maxBytes: input.maxBytes,
            part
          });
        } catch (error) {
          if (
            transcriptPart.messages.length === 1
            && embeddedMedia.size > 0
            && (isChatArchiveExportTooLargeError(error) || isChatArchiveExportRenderLimitError(error))
          ) {
            candidateDocument = await this.renderPreparedDocument({
              renderInput: { ...renderInput, embeddedMedia: new Map() },
              transcriptWithoutAvatars: transcriptPart.messagesWithoutAvatars,
              avatarDataUrls: avatarDataUrlsForTranscriptPart(transcriptPart.messages),
              primaryMessages,
              filename,
              maxBytes: input.maxBytes,
              part
            });
          } else if (
            transcriptPart.messages.length > 1
            && (isChatArchiveExportTooLargeError(error) || isChatArchiveExportRenderLimitError(error))
          ) {
            splitPartIndex = index;
            break;
          } else {
            throw error;
          }
        }
        candidateBufferBytes += candidateDocument.buffer.length;
        assertChatArchiveHtmlSetBufferSize({
          filename: prepared.filename,
          mimeType: mimeTypeForFormat(format),
          sizeBytes: candidateBufferBytes,
          messageCount: prepared.includedMessages.length,
          chatTitle: prepared.renderInput.chatTitle,
          format,
          coverage: prepared.renderInput.coverage
        });
        candidateDocuments.push(candidateDocument);
      }

      if (splitPartIndex === undefined) {
        documents = candidateDocuments;
        break;
      }
      if (transcriptParts.length >= MAX_CHAT_ARCHIVE_HTML_SET_PARTS) {
        assertChatArchiveHtmlSetPartCount({
          filename: prepared.filename,
          chatTitle: prepared.renderInput.chatTitle,
          messageCount: prepared.includedMessages.length,
          timelineEntryCount: prepared.renderInput.messages.length,
          partCount: transcriptParts.length + 1
        });
      }
      transcriptParts.splice(
        splitPartIndex,
        1,
        ...bisectTranscriptPart(transcriptParts[splitPartIndex]!)
      );
    }

    return {
      format,
      documents,
      messageCount: prepared.includedMessages.length,
      messageTypeCounts: countMessageTypes(prepared.includedMessages),
      placeholderMessageTypeCounts: countPlaceholderMessageTypes(prepared.includedMessages),
      chatTitle: prepared.renderInput.chatTitle,
      coverage: prepared.renderInput.coverage,
      generatedAt: prepared.renderInput.generatedAt,
      timelineEntryCount: prepared.renderInput.messages.length
    };
  }

  private async prepareChatExport(
    input: ChatArchiveExportInput,
    options: {
      enforceWholeDocumentRenderLimit: boolean;
      htmlSet?: { maxTimelineEntriesPerPart: number } | undefined;
    }
  ): Promise<PreparedChatArchiveExport> {
    if (!input.skipAuthorization) {
      const allowed = await this.access.canReadChat(input.actorWid, input.chatId, input.policy);
      if (!allowed) {
        throw new Error('You do not have access to that archived chat.');
      }
    }

    const format = input.format ?? 'pdf';
    const maxMessages = normalizedExportMaxMessages(input.maxMessages);
    const overflowStrategy = normalizedOverflowStrategy(input.overflowStrategy);
    const [chat] = await this.archive.listChats({ chatIds: [input.chatId], includeExpired: false });
    const chatTitle = chat?.chatDisplayName || chat?.groupDisplayName || input.chatId;
    const completeFilename = `${safeFilename(chatTitle)}-archive.${format}`;
    const primaryListInput = {
      chatId: input.chatId,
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
    if (options.htmlSet && preflightMessageCount !== null) {
      const preflightIncludedMessageCount = Math.min(preflightMessageCount, maxMessages);
      assertChatArchiveHtmlSetPartCount({
        filename: completeFilename,
        chatTitle,
        messageCount: preflightIncludedMessageCount,
        timelineEntryCount: preflightIncludedMessageCount,
        partCount: htmlSetPartCount(
          preflightIncludedMessageCount,
          options.htmlSet.maxTimelineEntriesPerPart
        )
      });
    }
    if (
      (options.enforceWholeDocumentRenderLimit || options.htmlSet)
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
        estimatedCharacters: options.htmlSet
          ? estimateChatArchiveHtmlSetMetricsCharacters({
              messageCount: preflightMessageCount,
              bodyCharacterCount: preflightMetrics.bodyCharacterCount,
              maxTimelineEntriesPerPart: options.htmlSet.maxTimelineEntriesPerPart
            })
          : estimateArchiveExportMetricsCharacters(
              format,
              preflightMessageCount,
              preflightMetrics.bodyCharacterCount
            ),
        ...(options.htmlSet
          ? { maxEstimatedCharacters: MAX_CHAT_ARCHIVE_HTML_SET_ESTIMATED_RENDER_CHARACTERS }
          : {})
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
    const generatedAt = new Date();
    const transcriptOptions = {
      ...(input.since ? { since: input.since } : {}),
      ...(input.until ? { until: input.until } : {})
    };
    const transcriptWithoutAvatars = buildChatArchiveTranscript(renderRows, transcriptOptions).messages;
    if (options.htmlSet) {
      const projectedPartCount = htmlSetPartCount(
        transcriptWithoutAvatars.length,
        options.htmlSet.maxTimelineEntriesPerPart
      );
      assertChatArchiveHtmlSetPartCount({
        filename: coverage.completeness === 'partial'
          ? `${safeFilename(chatTitle)}-archive-partial.${format}`
          : completeFilename,
        chatTitle,
        messageCount: selection.included.length,
        timelineEntryCount: transcriptWithoutAvatars.length,
        partCount: projectedPartCount
      });
      assertChatArchiveExportRenderCharacters({
        filename: coverage.completeness === 'partial'
          ? `${safeFilename(chatTitle)}-archive-partial.${format}`
          : completeFilename,
        mimeType: mimeTypeForFormat(format),
        chatTitle,
        format,
        messageCount: selection.included.length,
        estimatedCharacters: estimateChatArchiveHtmlSetRenderCharacters({
          messages: transcriptWithoutAvatars,
          partCount: projectedPartCount
        }),
        maxEstimatedCharacters: MAX_CHAT_ARCHIVE_HTML_SET_ESTIMATED_RENDER_CHARACTERS
      });
    }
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
    const embeddedMedia = format === 'html' && !input.linkedMediaUrlForId
      ? await this.embeddedMedia(selection.included, { maxBytes: embeddedMediaMaxBytes })
      : format === 'pdf'
        ? await this.embeddedMedia(selection.included, { imagesOnly: true, maxBytes: embeddedMediaMaxBytes })
        : new Map<string, EmbeddedArchiveMedia>();
    const avatarDataUrls = format === 'html' || format === 'pdf'
      ? await this.archive.avatarDataUrlsForMessages?.(renderRows, {
          maxDataUrlCharacters: MAX_EMBEDDED_AVATAR_DATA_URL_CHARS
        }) ?? new Map<string, string>()
      : new Map<string, string>();
    const transcriptMessages = buildChatArchiveTranscript(renderRows, {
      avatarDataUrls,
      ...transcriptOptions
    }).messages;
    const renderInput = {
      format,
      chatTitle,
      chatId: input.chatId,
      communityTitle: chat?.communityDisplayName ?? undefined,
      actorWid: input.actorWid,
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
      messageTypeCounts: countMessageTypes(input.primaryMessages),
      placeholderMessageTypeCounts: countPlaceholderMessageTypes(input.primaryMessages),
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
    options: { imagesOnly?: boolean; maxBytes: number }
  ): Promise<Map<string, EmbeddedArchiveMedia>> {
    const mediaById = new Map(messages
      .flatMap((message) => mediaForMessage(message))
      .filter((media) => media.hasBinary && (
        !options.imagesOnly
        || (isSafeInlineArchiveMediaMimeType(media.mimeType) && normalizedArchiveMediaMimeType(media.mimeType).startsWith('image/'))
      ))
      .map((media) => [media.id, media] as const));
    const media = [...mediaById.values()].sort((left, right) =>
      embeddedMediaPriority(left) - embeddedMediaPriority(right)
    );
    const embedded = new Map<string, EmbeddedArchiveMedia>();
    let embeddedBytes = 0;
    for (const entry of media) {
      const remainingBytes = options.maxBytes - embeddedBytes;
      if (remainingBytes <= 0 || entry.sizeBytes === null || entry.sizeBytes === undefined || entry.sizeBytes > remainingBytes) {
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
      embedded.set(entry.id, {
        filename: download.media.filename ?? undefined,
        mimeType: download.media.mimeType || 'application/octet-stream',
        dataUrl: dataUrl(download.media.mimeType || 'application/octet-stream', download.buffer)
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

function htmlSetPartCount(timelineEntryCount: number, maxTimelineEntriesPerPart: number): number {
  return Math.max(1, Math.ceil(timelineEntryCount / maxTimelineEntriesPerPart));
}

function assertChatArchiveHtmlSetPartCount(input: {
  filename: string;
  chatTitle: string;
  messageCount: number;
  timelineEntryCount: number;
  partCount: number;
}): void {
  if (input.partCount <= MAX_CHAT_ARCHIVE_HTML_SET_PARTS) {
    return;
  }
  throw new ChatArchiveExportPartLimitError({
    ...input,
    mimeType: mimeTypeForFormat('html'),
    format: 'html',
    maxParts: MAX_CHAT_ARCHIVE_HTML_SET_PARTS
  });
}

export function assertChatArchiveHtmlSetBufferSize(summary: ChatArchiveExportSummary): void {
  assertChatArchiveExportSize(summary, MAX_CHAT_ARCHIVE_HTML_SET_BUFFER_BYTES);
}

function splitTranscriptIntoParts(
  messages: ChatArchiveTranscriptMessage[],
  messagesWithoutAvatars: ChatArchiveTranscriptMessage[],
  maxEntries: number
): ChatArchiveTranscriptPart[] {
  if (messages.length !== messagesWithoutAvatars.length) {
    throw new Error('Archive transcript variants do not contain the same number of timeline entries.');
  }
  if (messages.length === 0) {
    return [{ messages: [], messagesWithoutAvatars: [] }];
  }
  const parts: ChatArchiveTranscriptPart[] = [];
  // Number multipart HTML from the newest range so opening or delivering part
  // 001 agrees with the rich document's default newest-first age order. Keep
  // entries inside each part chronological; the HTML renderer owns its local
  // presentation order and part ranges remain conventional earliest-to-latest.
  for (let end = messages.length; end > 0; end -= maxEntries) {
    const start = Math.max(0, end - maxEntries);
    parts.push({
      messages: messages.slice(start, end),
      messagesWithoutAvatars: messagesWithoutAvatars.slice(start, end)
    });
  }
  return parts;
}

function bisectTranscriptPart(part: ChatArchiveTranscriptPart): [ChatArchiveTranscriptPart, ChatArchiveTranscriptPart] {
  if (part.messages.length <= 1 || part.messages.length !== part.messagesWithoutAvatars.length) {
    throw new Error('Archive transcript part cannot be subdivided.');
  }
  const midpoint = Math.floor(part.messages.length / 2);
  return [
    {
      messages: part.messages.slice(midpoint),
      messagesWithoutAvatars: part.messagesWithoutAvatars.slice(midpoint)
    },
    {
      messages: part.messages.slice(0, midpoint),
      messagesWithoutAvatars: part.messagesWithoutAvatars.slice(0, midpoint)
    }
  ];
}

function partFilename(filename: string, partNumber: number, partCount: number): string {
  if (partCount === 1) {
    return filename;
  }
  const extensionIndex = filename.lastIndexOf('.');
  const basename = extensionIndex > 0 ? filename.slice(0, extensionIndex) : filename;
  const extension = extensionIndex > 0 ? filename.slice(extensionIndex) : '';
  const width = Math.max(3, String(partCount).length);
  return `${basename}-part-${String(partNumber).padStart(width, '0')}-of-${String(partCount).padStart(width, '0')}${extension}`;
}

function primaryMessagesForTranscriptPart(
  messages: ChatArchiveTranscriptMessage[],
  primaryMessagesById: ReadonlyMap<string, ChatArchiveSearchResult>
): ChatArchiveSearchResult[] {
  return messages.flatMap((message) => {
    if (message.kind !== 'message') {
      return [];
    }
    const primaryMessage = primaryMessagesById.get(message.id);
    return primaryMessage ? [primaryMessage] : [];
  });
}

function embeddedMediaForTranscriptPart(
  messages: ChatArchiveTranscriptMessage[],
  embeddedMedia: ReadonlyMap<string, EmbeddedArchiveMedia>
): Map<string, EmbeddedArchiveMedia> {
  const mediaIds = new Set(messages.flatMap((message) => mediaForMessage(message).map((media) => media.id)));
  return new Map([...mediaIds].flatMap((mediaId) => {
    const embedded = embeddedMedia.get(mediaId);
    return embedded ? [[mediaId, embedded] as const] : [];
  }));
}

function avatarDataUrlsForTranscriptPart(
  messages: ChatArchiveTranscriptMessage[]
): Map<string, string> {
  const urls = uniqueStrings(messages.flatMap((message) => [
    message.author.avatarDataUrl,
    message.reactionEvent?.reactor.avatarDataUrl,
    message.objectStateEvent?.actor.avatarDataUrl
  ].filter((value): value is string => Boolean(value))));
  return new Map(urls.map((url) => [url, url]));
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

function estimateChatArchiveHtmlSetMetricsCharacters(input: {
  messageCount: number;
  bodyCharacterCount: number;
  maxTimelineEntriesPerPart: number;
}): number {
  const partCount = htmlSetPartCount(input.messageCount, input.maxTimelineEntriesPerPart);
  return addEstimatedCharacters(
    estimateArchiveExportMetricsCharacters('html', input.messageCount, input.bodyCharacterCount),
    (partCount - 1) * ESTIMATED_ARCHIVE_DOCUMENT_STRUCTURAL_CHARACTERS
  );
}

function estimateChatArchiveHtmlSetRenderCharacters(input: {
  messages: ChatArchiveTranscriptMessage[];
  partCount: number;
}): number {
  return addEstimatedCharacters(
    estimateArchiveExportRenderCharacters({
      format: 'html',
      messages: input.messages,
      embeddedMedia: new Map(),
      avatarDataUrls: new Map()
    }),
    (input.partCount - 1) * ESTIMATED_ARCHIVE_DOCUMENT_STRUCTURAL_CHARACTERS
  );
}

function addEstimatedCharacters(left: number, right: number): number {
  return Math.min(Number.MAX_SAFE_INTEGER, left + right);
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

function countMessageTypes(messages: ChatArchiveSearchResult[]): Record<string, number> {
  const counts: Record<string, number> = {};
  for (const message of messages) {
    const messageType = message.messageType.trim() || 'unknown';
    counts[messageType] = (counts[messageType] ?? 0) + 1;
  }
  return counts;
}

function countPlaceholderMessageTypes(messages: ChatArchiveSearchResult[]): Record<string, number> {
  return countMessageTypes(messages.filter((message) =>
    message.archiveDisposition === 'technical_hidden'
    || message.archiveDisposition === 'unsupported_diagnostic'
  ));
}

interface PreparedChatArchiveExport {
  renderInput: ArchiveRenderInput;
  transcriptWithoutAvatars: ChatArchiveTranscriptMessage[];
  avatarDataUrls: Map<string, string>;
  includedMessages: ChatArchiveSearchResult[];
  filename: string;
}

interface ChatArchiveTranscriptPart {
  messages: ChatArchiveTranscriptMessage[];
  messagesWithoutAvatars: ChatArchiveTranscriptMessage[];
}

interface ArchiveRenderPart extends ChatArchiveExportDocumentPart {
  primaryMessageCount: number;
  timelineEntryCount: number;
  previousFilename: string | null;
  nextFilename: string | null;
}

interface ArchiveRenderInput {
  format: ChatArchiveExportFormat;
  chatTitle: string;
  chatId: string;
  communityTitle?: string | undefined;
  actorWid: string;
  generatedAt: Date;
  since?: Date | undefined;
  until?: Date | undefined;
  messageCount: number;
  coverage: ChatArchiveExportCoverage;
  messages: ChatArchiveTranscriptMessage[];
  embeddedMedia: Map<string, EmbeddedArchiveMedia>;
  linkedMediaUrlForId?: ((mediaId: string) => string) | undefined;
  part?: ArchiveRenderPart | undefined;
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

function renderTextCoverage(coverage: ChatArchiveExportCoverage): string[] {
  return [
    `Completeness: ${coverage.completeness === 'complete' ? 'Complete' : 'Partial archive'}`,
    `Messages: ${coverage.includedMessageCount}`,
    `Included messages: ${coverage.includedMessageCount} of ${coverage.totalMessageCount}`,
    `Omitted messages: ${coverage.omittedMessageCount}`,
    `Included range: ${messageRangeText(coverage.includedRange)}`,
    `Omitted range: ${messageRangeText(coverage.omittedRange)}`,
    ...(coverage.overflowStrategy
      ? [`Overflow handling: ${overflowStrategyText(coverage.overflowStrategy)}`]
      : [])
  ];
}

function renderHtmlCoverage(coverage: ChatArchiveExportCoverage): string {
  const lines = [
    `<div>Completeness: ${coverage.completeness === 'complete' ? 'Complete' : 'Partial archive'}</div>`,
    `<div>Messages: ${coverage.includedMessageCount}</div>`,
    `<div>Included messages: ${coverage.includedMessageCount} of ${coverage.totalMessageCount}</div>`,
    `<div>Omitted messages: ${coverage.omittedMessageCount}</div>`,
    `<div>Included range: ${escapeHtml(messageRangeText(coverage.includedRange))}</div>`,
    `<div>Omitted range: ${escapeHtml(messageRangeText(coverage.omittedRange))}</div>`,
    ...(coverage.overflowStrategy
      ? [`<div>Overflow handling: ${escapeHtml(overflowStrategyText(coverage.overflowStrategy))}</div>`]
      : [])
  ];
  return coverage.completeness === 'partial'
    ? `<div class="coverage-partial">${lines.join('')}</div>`
    : lines.join('');
}

function renderHtmlPartMetadata(part: ArchiveRenderPart | undefined): string {
  if (!part) {
    return '';
  }
  const range = part.firstMessageAt && part.lastMessageAt
    ? `${part.firstMessageAt.toISOString()} to ${part.lastMessageAt.toISOString()}`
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

function messageRangeText(range: ChatArchiveExportMessageRange | null): string {
  return range
    ? `${range.firstMessageAt.toISOString()} to ${range.lastMessageAt.toISOString()}`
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
  const coverageLines = renderTextCoverage(input.coverage);
  const header = [
    input.chatTitle,
    `Chat ID: ${input.chatId}`,
    ...(input.communityTitle ? [`Community: ${input.communityTitle}`] : []),
    `Exported by: ${input.actorWid}`,
    `Generated at: ${input.generatedAt.toISOString()}`,
    ...(input.since ? [`Since: ${input.since.toISOString()}`] : []),
    ...(input.until ? [`Until: ${input.until.toISOString()}`] : []),
    ...coverageLines,
    ...(input.messages.length !== input.messageCount ? [`Timeline entries: ${input.messages.length}`] : [])
  ];
  const body = input.messages.map((message) => {
    if (message.reactionEvent) {
      const target = message.reactionEvent.target;
      const targetText = target.text || (target.hasMedia ? `Attachment · ${target.typeLabel}` : target.typeLabel);
      return `[${message.timestamp.toISOString()}] *${message.reactionEvent.reactor.name} reacted to:*\n`
        + `  > ${target.author.name}: ${targetText}\n`
        + `  ${message.reactionEvent.emoji}`;
    }
    if (message.objectStateEvent) {
      const event = message.objectStateEvent;
      const targetText = event.target.text || (event.target.hasMedia ? `Attachment · ${event.target.typeLabel}` : event.target.typeLabel);
      return `[${message.timestamp.toISOString()}] *${event.actor.name} ${objectStateEventAction(message)}:*\n`
        + `  > ${event.target.author.name}: ${targetText}\n`
        + `  ${message.text}`;
    }
    const reply = message.reply
      ? `\n  Reply to ${message.reply.author?.name ?? 'message'}: ${replyText(message.reply)}`
      : '';
    const media = message.media.map((entry) => `\n  Attachment: ${mediaDisplayName(entry)}`).join('');
    const reactions = message.reactions.map((reaction) =>
      `\n  ${reaction.emoji} ${reaction.reactors.map((reactor) => reactor.name).join(', ')}`
    ).join('');
    const text = message.text || (!message.media.length && !message.objectView ? message.typeLabel : '');
    const object = renderObjectViewText(message);
    return `[${message.timestamp.toISOString()}] ${message.author.name}: ${text}${object}${reply}${media}${reactions}`;
  });
  return `${header.join('\n')}\n\n${body.join('\n')}`;
}

function renderHtmlExport(input: ArchiveRenderInput): string {
  const timelineIndex = new Map(input.messages.map((message, index) => [message, index] as const));
  const newestMessages = htmlMessagesForAgeOrder(input.messages, timelineIndex, 'newest');
  const messagePages = htmlMessagePages(newestMessages);
  const oldestMessagePages = htmlMessagePages(input.messages);
  const paginatedMessages = messagePages.length > 1;
  const media = collectMediaItems(input.messages);
  const avatarAssets = collectAvatarAssets(input.messages);
  const newestMessagePage = new Map(messagePages.flatMap((messages, pageIndex) =>
    messages.map((message) => [message, pageIndex + 1] as const)
  ));
  const oldestMessagePage = new Map(oldestMessagePages.flatMap((messages, pageIndex) =>
    messages.map((message) => [message, pageIndex + 1] as const)
  ));
  const contentSecurityPolicy = chatArchiveHtmlContentSecurityPolicy();
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta http-equiv="Content-Security-Policy" content="${contentSecurityPolicy}">
  <meta name="referrer" content="no-referrer">
  <title>${escapeHtml(input.chatTitle)} archive${input.part ? ` · Part ${input.part.partNumber} of ${input.part.partCount}` : ''}</title>
  <style>
    :root { color-scheme: dark; --app: #111b21; --chat: #0b141a; --incoming: #202c33; --outgoing: #005c4b; --text: #e9edef; --muted: #8696a0; --accent: #00a884; --quote: #182229; --line: rgba(134,150,160,.2); }
    * { box-sizing: border-box; }
    body { font-family: "Segoe UI", "Liberation Sans", Arial, sans-serif; margin: 0; color: var(--text); background: var(--app); }
    main { max-width: 1000px; min-height: 100vh; margin: 0 auto; padding: 0 24px 32px; background-color: var(--chat); background-image: radial-gradient(circle at 18px 18px, rgba(134,150,160,.045) 1.2px, transparent 1.4px), radial-gradient(circle at 4px 42px, rgba(134,150,160,.03) 1px, transparent 1.3px); background-size: 52px 52px, 64px 64px; }
    header { position: sticky; top: 0; z-index: 2; margin: 0 -24px 20px; padding: 18px 24px; background: rgba(32,44,51,.98); border-bottom: 1px solid var(--line); }
    h1 { font-size: 22px; margin: 0 0 6px; }
    .meta { color: var(--muted); font-size: 13px; line-height: 1.5; }
    .coverage-partial { margin-top: 8px; padding: 8px 10px; color: #fff4ce; background: #4b3b12; border: 1px solid #8b6f22; border-radius: 6px; }
    .part-meta { margin-top: 10px; padding: 9px 11px; color: #d1d7db; background: rgba(11,20,26,.45); border: 1px solid var(--line); border-radius: 7px; }
    .part-navigation { display: flex; flex-wrap: wrap; justify-content: space-between; gap: 8px 18px; margin-top: 6px; }
    .day { width: fit-content; margin: 24px auto 12px; padding: 6px 12px; color: #d1d7db; background: #182229; border-radius: 8px; font-size: 12px; box-shadow: 0 1px 1px rgba(0,0,0,.2); }
    .message-row { display: flex; align-items: flex-end; gap: 7px; margin: 3px 0; }
    .message-row.outgoing { justify-content: flex-end; }
    .message-row.system { justify-content: center; margin: 10px 0; }
    .message { position: relative; width: fit-content; max-width: min(72%, 680px); background: var(--incoming); border-radius: 8px; padding: 7px 9px 6px; box-shadow: 0 1px 1px rgba(0,0,0,.22); }
    .outgoing .message { background: var(--outgoing); }
    .system .message { max-width: min(78%, 720px); background: rgba(32,44,51,.92); border: 1px solid var(--line); }
    .avatar { width: 28px; height: 28px; flex: 0 0 28px; border-radius: 50%; object-fit: cover; background: #2a3942; }
    .avatar-image { background-position: center; background-repeat: no-repeat; background-size: cover; }
    .avatar-fallback { display: grid; place-items: center; color: #d1d7db; font-size: 12px; font-weight: 700; }
    ${renderAvatarAssetCss(avatarAssets)}
    .message-head { display: flex; gap: 10px; align-items: baseline; color: var(--muted); font-size: 11px; margin-bottom: 3px; }
    .author { color: #53bdeb; font-weight: 600; }
    .outgoing .author { color: #d9fdd3; }
    .quote { margin: 1px 0 6px; padding: 7px 9px; border-left: 4px solid #06cf9c; border-radius: 6px; background: rgba(11,20,26,.48); color: #d1d7db; }
    .quote-author { color: #06cf9c; font-size: 12px; font-weight: 600; margin-bottom: 2px; }
    .quote-text { color: var(--muted); font-size: 12px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .body { white-space: pre-wrap; overflow-wrap: anywhere; line-height: 1.45; }
    .message-kind { color: var(--muted); font-style: italic; }
    .reactions { display: flex; flex-wrap: wrap; gap: 4px; margin: 5px 0 -12px 4px; }
    .reaction { padding: 2px 7px; border: 1px solid rgba(134,150,160,.28); border-radius: 999px; background: #182229; font-size: 13px; cursor: help; }
    .reaction-emoji { font-family: "Segoe UI Emoji", "Noto Color Emoji", "Apple Color Emoji", sans-serif; }
    .reaction-event-lead { margin-bottom: 6px; color: #d1d7db; font-style: italic; }
    .reaction-event-emoji { margin-top: 7px; text-align: center; font-family: "Segoe UI Emoji", "Noto Color Emoji", "Apple Color Emoji", sans-serif; font-size: 22px; }
    .object-event-value { margin-top: 7px; text-align: center; font-weight: 600; }
    .object-card { margin-top: 7px; padding: 9px; border: 1px solid var(--line); border-radius: 7px; background: rgba(11,20,26,.35); }
    .object-title { font-weight: 700; margin-bottom: 5px; }
    .object-option { display: flex; justify-content: space-between; gap: 16px; padding: 3px 0; border-top: 1px solid var(--line); }
    .object-option:first-of-type { border-top: 0; }
    .archive-view-state { display: block; width: 0; height: 0; overflow: hidden; }
    .tabs { display: flex; gap: 8px; margin: 20px 0; }
    .tabs a { border: 1px solid var(--line); border-radius: 999px; padding: 7px 13px; background: var(--incoming); color: var(--text); text-decoration: none; }
    .tabs .tab-messages { background: var(--accent); color: #071a14; border-color: var(--accent); }
    .archive-enhanced .tabs a { background: var(--incoming); color: var(--text); border-color: var(--line); }
    .archive-enhanced .tabs a[aria-current="page"] { background: var(--accent); color: #071a14; border-color: var(--accent); }
    #archive-view-media:target ~ .tabs .tab-messages, #archive-view-media-newest:target ~ .tabs .tab-messages, #archive-view-media-oldest:target ~ .tabs .tab-messages { background: var(--incoming); color: var(--text); border-color: var(--line); }
    #archive-view-media:target ~ .tabs .tab-media, #archive-view-media-newest:target ~ .tabs .tab-media, #archive-view-media-oldest:target ~ .tabs .tab-media { background: var(--accent); color: #071a14; border-color: var(--accent); }
    #messages-panel { display: block; }
    #media-panel { display: none; }
    .archive-enhanced.archive-media-view #messages-panel { display: none; }
    .archive-enhanced.archive-media-view #media-panel { display: block; }
    #archive-view-media:target ~ #messages-panel, #archive-view-media-newest:target ~ #messages-panel, #archive-view-media-oldest:target ~ #messages-panel { display: none; }
    #archive-view-media:target ~ #media-panel, #archive-view-media-newest:target ~ #media-panel, #archive-view-media-oldest:target ~ #media-panel { display: block; }
    .archive-order-controls { display: none; width: fit-content; margin: 0 auto 14px; padding: 8px 10px; border: 1px solid var(--line); border-radius: 10px; background: rgba(32,44,51,.92); }
    .archive-enhanced .archive-order-controls { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 8px; }
    .archive-order-controls legend { float: left; margin-right: 4px; padding: 5px 4px; color: var(--muted); font-size: 12px; }
    .archive-order-option { display: inline-flex; align-items: center; min-height: 32px; padding: 5px 10px; border: 1px solid var(--line); border-radius: 999px; color: var(--text); cursor: pointer; }
    .archive-order-option:hover { border-color: var(--accent); }
    .archive-order-option:has(input:checked) { color: #071a14; background: var(--accent); border-color: var(--accent); }
    .archive-order-option:has(input:focus-visible) { outline: 3px solid rgba(0,168,132,.55); outline-offset: 2px; }
    .archive-order-option input { position: absolute; width: 1px; height: 1px; margin: -1px; padding: 0; overflow: hidden; clip: rect(0 0 0 0); clip-path: inset(50%); white-space: nowrap; border: 0; }
    .archive-message-page { display: block; }
    .archive-enhanced .archive-message-page[hidden] { display: none; }
    .archive-timeline-entry[hidden], [hidden] { display: none !important; }
    .message-pagination { display: none; flex-wrap: wrap; align-items: center; justify-content: center; gap: 7px; margin: 14px 0; color: var(--muted); font-size: 12px; }
    .archive-enhanced .message-pagination:not([hidden]) { display: flex; }
    .message-pagination-controls { display: flex; flex-wrap: wrap; align-items: center; justify-content: center; gap: 6px; }
    .message-page-status { min-width: 170px; text-align: center; color: #d1d7db; }
    .message-page-button { display: inline-flex; align-items: center; min-height: 30px; padding: 5px 9px; border: 1px solid var(--line); border-radius: 999px; background: var(--incoming); color: var(--text); cursor: pointer; text-decoration: none; }
    .message-page-button:hover { border-color: var(--accent); }
    .message-page-button[aria-disabled="true"] { color: var(--muted); cursor: default; opacity: .55; }
    .message-pagination-all { display: none; }
    .media-list { display: grid; grid-template-columns: repeat(auto-fit, minmax(260px, 1fr)); gap: 10px; }
    .media-item { background: var(--incoming); border: 1px solid var(--line); border-radius: 8px; padding: 12px 14px; }
    .media-preview { margin: 8px 0 0; }
    .media-preview img, .media-preview video { display: block; max-width: 100%; max-height: 70vh; border-radius: 6px; background: #111b21; }
    .media-preview audio { display: block; width: 100%; }
    .media-preview figcaption { margin-top: 6px; color: var(--muted); font-size: 12px; line-height: 1.4; overflow-wrap: anywhere; }
    .media-conversation-link { color: #53bdeb; cursor: pointer; }
    a { color: #53bdeb; }
    @media (max-width: 680px) { main { padding-inline: 10px; } header { margin-inline: -10px; padding-inline: 14px; } .message { max-width: 88%; } }
    @media print {
      header { position: static; }
      .tabs, .archive-view-state, .archive-order-controls, .message-pagination, .message-pagination-all { display: none !important; }
      #messages-panel, .archive-message-page, .archive-message-page[hidden] { display: block !important; }
      #media-panel { display: none !important; }
      .archive-media-view #messages-panel { display: none !important; }
      .archive-media-view #media-panel { display: block !important; }
      #archive-view-media:target ~ #messages-panel, #archive-view-media-newest:target ~ #messages-panel, #archive-view-media-oldest:target ~ #messages-panel { display: none !important; }
      #archive-view-media:target ~ #media-panel, #archive-view-media-newest:target ~ #media-panel, #archive-view-media-oldest:target ~ #media-panel { display: block !important; }
    }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>${escapeHtml(input.chatTitle)}</h1>
      <div class="meta">
        <div>Chat ID: ${escapeHtml(input.chatId)}</div>
        ${input.communityTitle ? `<div>Community: ${escapeHtml(input.communityTitle)}</div>` : ''}
        <div>Exported by: ${escapeHtml(input.actorWid)}</div>
        <div>Generated at: ${escapeHtml(input.generatedAt.toISOString())}</div>
        ${input.since ? `<div>Since: ${escapeHtml(input.since.toISOString())}</div>` : ''}
        ${input.until ? `<div>Until: ${escapeHtml(input.until.toISOString())}</div>` : ''}
        ${renderHtmlCoverage(input.coverage)}
        ${input.messages.length !== input.messageCount ? `<div>Timeline entries: ${input.messages.length}</div>` : ''}
        ${renderHtmlPartMetadata(input.part)}
      </div>
    </header>
    ${renderHtmlArchiveViewStates(messagePages.length)}
    <nav class="tabs" aria-label="Archive sections"><a class="tab-messages" data-archive-messages-link href="#archive-view-message-newest-page-1">Messages</a><a class="tab-media" data-archive-media-link href="#archive-view-media-newest">Media (${media.length})</a></nav>
    <section id="messages-panel" tabindex="-1" aria-label="Archive messages">
      ${renderHtmlAgeOrderControls(input.messages.length)}
      <div class="archive-message-pages" id="archive-message-pages" data-page-size="${DEFAULT_CHAT_ARCHIVE_HTML_TIMELINE_ENTRIES_PER_PAGE}">
      ${messagePages.map((messages, index) => renderHtmlMessagePage({
        messages,
        pageNumber: index + 1,
        pageCount: messagePages.length,
        paginated: paginatedMessages,
        embeddedMedia: input.embeddedMedia,
        linkedMediaUrlForId: input.linkedMediaUrlForId,
        avatarAssets,
        timelineIndex
      })).join('\n')}
      </div>
      ${paginatedMessages ? renderHtmlShowAllMessagePagesNavigation(input.messages.length) : ''}
    </section>
    <section id="media-panel" tabindex="-1" aria-label="Archive media">
      <div class="media-list">${media.map((entry) => renderHtmlMediaItem(
        entry,
        newestMessagePage,
        oldestMessagePage
      )).join('\n')}</div>
    </section>
  </main>
  <script>${CHAT_ARCHIVE_HTML_ENHANCEMENT_SCRIPT}</script>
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

type ChatArchiveHtmlAgeOrder = 'newest' | 'oldest';

function htmlMessagesForAgeOrder(
  messages: ChatArchiveTranscriptMessage[],
  timelineIndex: ReadonlyMap<ChatArchiveTranscriptMessage, number>,
  order: ChatArchiveHtmlAgeOrder
): ChatArchiveTranscriptMessage[] {
  if (order === 'oldest') {
    return [...messages];
  }
  return [...messages].sort((left, right) =>
    right.timestamp.getTime() - left.timestamp.getTime()
    || (timelineIndex.get(left) ?? 0) - (timelineIndex.get(right) ?? 0)
  );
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

function renderHtmlAgeOrderControls(timelineEntryCount: number): string {
  if (timelineEntryCount < 2) {
    return '';
  }
  return `<fieldset class="archive-order-controls">
    <legend>Message order</legend>
    <label class="archive-order-option" for="archive-order-newest"><input type="radio" id="archive-order-newest" name="archive-message-order" value="newest" checked>Newest first</label>
    <label class="archive-order-option" for="archive-order-oldest"><input type="radio" id="archive-order-oldest" name="archive-message-order" value="oldest">Oldest first</label>
  </fieldset>`;
}

function renderHtmlMessagePage(input: {
  messages: ChatArchiveTranscriptMessage[];
  pageNumber: number;
  pageCount: number;
  paginated: boolean;
  embeddedMedia: Map<string, EmbeddedArchiveMedia>;
  linkedMediaUrlForId: ((mediaId: string) => string) | undefined;
  avatarAssets: Map<string, string>;
  timelineIndex: ReadonlyMap<ChatArchiveTranscriptMessage, number>;
}): string {
  const pageLabel = input.paginated
    ? `Message page ${input.pageNumber} of ${input.pageCount}`
    : 'Messages';
  const navigation = input.paginated
    ? renderHtmlMessagePageNavigation(input.pageNumber, input.pageCount)
    : '';
  return `<section class="archive-message-page" id="archive-message-page-${input.pageNumber}" role="region" aria-label="${pageLabel}" tabindex="-1">
    ${navigation}
    <div class="archive-message-page-entries">
      ${input.messages.map((message, pageIndex) => renderHtmlTimelineEntry({
        message,
        showDay: pageIndex === 0
          || input.messages[pageIndex - 1]?.timestamp.toISOString().slice(0, 10)
            !== message.timestamp.toISOString().slice(0, 10),
        timelineIndex: input.timelineIndex.get(message) ?? 0,
        embeddedMedia: input.embeddedMedia,
        linkedMediaUrlForId: input.linkedMediaUrlForId,
        avatarAssets: input.avatarAssets
      })).join('\n')}
    </div>
    ${navigation}
  </section>`;
}

function renderHtmlTimelineEntry(input: {
  message: ChatArchiveTranscriptMessage;
  showDay: boolean;
  timelineIndex: number;
  embeddedMedia: Map<string, EmbeddedArchiveMedia>;
  linkedMediaUrlForId: ((mediaId: string) => string) | undefined;
  avatarAssets: Map<string, string>;
}): string {
  const day = input.message.timestamp.toISOString().slice(0, 10);
  return `<div class="archive-timeline-entry" data-archive-index="${input.timelineIndex}" data-archive-timestamp="${input.message.timestamp.getTime()}" data-archive-day="${day}">
    <div class="day"${input.showDay ? '' : ' hidden'}>${escapeHtml(day)}</div>
    ${renderHtmlMessage(
      input.message,
      input.embeddedMedia,
      input.linkedMediaUrlForId,
      input.avatarAssets
    )}
  </div>`;
}

function renderHtmlMessagePageNavigation(pageNumber: number, pageCount: number): string {
  const first = pageNumber === 1
    ? '<span class="message-page-button" aria-disabled="true">First</span>'
    : '<a class="message-page-button" data-archive-page-link="1" href="#archive-view-message-newest-page-1" aria-label="First message page">First</a>';
  const previous = pageNumber === 1
    ? '<span class="message-page-button" aria-disabled="true">Previous</span>'
    : `<a class="message-page-button" data-archive-page-link="${pageNumber - 1}" href="#archive-view-message-newest-page-${pageNumber - 1}" aria-label="Previous message page">Previous</a>`;
  const next = pageNumber === pageCount
    ? '<span class="message-page-button" aria-disabled="true">Next</span>'
    : `<a class="message-page-button" data-archive-page-link="${pageNumber + 1}" href="#archive-view-message-newest-page-${pageNumber + 1}" aria-label="Next message page">Next</a>`;
  const last = pageNumber === pageCount
    ? '<span class="message-page-button" aria-disabled="true">Last</span>'
    : `<a class="message-page-button" data-archive-page-link="${pageCount}" href="#archive-view-message-newest-page-${pageCount}" aria-label="Last message page">Last</a>`;
  return `<nav class="message-pagination" aria-label="Message page navigation">
    <div class="message-pagination-controls">${first}${previous}</div>
    <span class="message-page-status" aria-current="page">Page ${pageNumber} of ${pageCount}</span>
    <div class="message-pagination-controls">${next}${last}<a class="message-page-button" data-archive-all-link href="#archive-view-message-newest-all">Show all</a></div>
  </nav>`;
}

function renderHtmlShowAllMessagePagesNavigation(timelineEntryCount: number): string {
  return `<nav class="message-pagination message-pagination-all" aria-label="Message page navigation">
    <span class="message-page-status">Showing all ${timelineEntryCount} timeline entries</span>
    <a class="message-page-button" data-archive-page-link="1" href="#archive-view-message-newest-page-1">Return to page 1</a>
  </nav>`;
}

function renderPdfHtmlExport(input: ArchiveRenderInput): string {
  const days = groupMessagesByDay(input.messages);
  const avatarAssets = collectAvatarAssets(input.messages);
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <title>${escapeHtml(input.chatTitle)} archive</title>
  <style>
    @page { size: A4; margin: 16mm 14mm; }
    * { box-sizing: border-box; }
    body { font-family: Arial, "Liberation Sans", sans-serif; margin: 0; color: #e9edef; background: #0b141a; font-size: 11px; line-height: 1.45; -webkit-print-color-adjust: exact; print-color-adjust: exact; }
    main { width: 100%; }
    header { border-bottom: 1px solid rgba(134,150,160,.25); margin-bottom: 14px; padding: 10px; background: #202c33; }
    h1 { font-size: 22px; margin: 0 0 6px; font-weight: 700; }
    .meta { color: #8696a0; font-size: 10px; line-height: 1.4; overflow-wrap: anywhere; }
    .coverage-partial { margin-top: 6px; padding: 5px 7px; color: #fff4ce; background: #4b3b12; border: 1px solid #8b6f22; border-radius: 4px; }
    .day { width: fit-content; margin: 16px auto 8px; padding: 4px 9px; color: #d1d7db; background: #182229; border-radius: 6px; font-size: 10px; font-weight: 700; break-after: avoid; }
    .message-row { display: flex; align-items: flex-end; gap: 5px; margin: 4px 0; }
    .message-row.outgoing { justify-content: flex-end; }
    .message-row.system { justify-content: center; margin: 8px 0; }
    .message { width: fit-content; max-width: 74%; background: #202c33; border-radius: 6px; padding: 7px 9px; break-inside: avoid; page-break-inside: avoid; }
    .outgoing .message { background: #005c4b; }
    .system .message { max-width: 82%; border: 1px solid rgba(134,150,160,.3); background: #182229; }
    .avatar { width: 22px; height: 22px; flex: 0 0 22px; border-radius: 50%; object-fit: cover; background: #2a3942; }
    .avatar-image { background-position: center; background-repeat: no-repeat; background-size: cover; }
    .avatar-fallback { display: grid; place-items: center; color: #d1d7db; font-size: 9px; font-weight: 700; }
    ${renderAvatarAssetCss(avatarAssets)}
    .message-head { display: flex; gap: 8px; align-items: baseline; color: #8696a0; font-size: 9px; margin-bottom: 3px; }
    .author { color: #53bdeb; font-weight: 700; }
    .outgoing .author { color: #d9fdd3; }
    .quote { margin: 1px 0 5px; padding: 5px 7px; border-left: 3px solid #06cf9c; border-radius: 4px; background: rgba(11,20,26,.5); }
    .quote-author { color: #06cf9c; font-weight: 700; font-size: 9px; }
    .quote-text { color: #8696a0; font-size: 9px; white-space: nowrap; overflow: hidden; text-overflow: ellipsis; }
    .body { white-space: pre-wrap; overflow-wrap: anywhere; }
    .message-kind { color: #8696a0; font-style: italic; }
    .reactions { margin: 4px 0 -10px 3px; }
    .reaction { display: inline-block; margin-right: 3px; padding: 1px 5px; border: 1px solid rgba(134,150,160,.3); border-radius: 999px; background: #182229; }
    .reaction-emoji { font-family: "Noto Color Emoji", "Segoe UI Emoji", "Apple Color Emoji", sans-serif; }
    .reaction-event-lead { margin-bottom: 5px; color: #d1d7db; font-style: italic; }
    .reaction-event-emoji { margin-top: 5px; text-align: center; font-family: "Noto Color Emoji", "Segoe UI Emoji", "Apple Color Emoji", sans-serif; font-size: 17px; }
    .object-event-value { margin-top: 5px; text-align: center; font-weight: 700; }
    .object-card { margin-top: 6px; padding: 6px; border: 1px solid rgba(134,150,160,.3); border-radius: 5px; background: rgba(11,20,26,.35); }
    .object-title { font-weight: 700; margin-bottom: 4px; }
    .object-option { display: flex; justify-content: space-between; gap: 10px; padding: 2px 0; border-top: 1px solid rgba(134,150,160,.2); }
    .media-preview { margin: 8px 0 0; break-inside: avoid; page-break-inside: avoid; }
    .media-preview img { display: block; max-width: 100%; max-height: 120mm; border-radius: 4px; background: #111b21; }
    .media-preview figcaption, .media-note { margin-top: 5px; color: #8696a0; font-size: 9px; line-height: 1.35; overflow-wrap: anywhere; }
    a { color: #53bdeb; text-decoration: none; }
  </style>
</head>
<body>
  <main>
    <header>
      <h1>${escapeHtml(input.chatTitle)}</h1>
      <div class="meta">
        <div>Chat ID: ${escapeHtml(input.chatId)}</div>
        ${input.communityTitle ? `<div>Community: ${escapeHtml(input.communityTitle)}</div>` : ''}
        <div>Exported by: ${escapeHtml(input.actorWid)}</div>
        <div>Generated at: ${escapeHtml(input.generatedAt.toISOString())}</div>
        ${input.since ? `<div>Since: ${escapeHtml(input.since.toISOString())}</div>` : ''}
        ${input.until ? `<div>Until: ${escapeHtml(input.until.toISOString())}</div>` : ''}
        ${renderHtmlCoverage(input.coverage)}
        ${input.messages.length !== input.messageCount ? `<div>Timeline entries: ${input.messages.length}</div>` : ''}
      </div>
    </header>
    ${days.map(([day, messages]) => `
      <section>
        <div class="day">${escapeHtml(day)}</div>
        ${messages.map((message) => renderPdfMessage(message, input.embeddedMedia, avatarAssets)).join('\n')}
      </section>
    `).join('\n')}
  </main>
</body>
</html>`;
}

function renderHtmlMessage(
  message: ChatArchiveTranscriptMessage,
  embeddedMedia: Map<string, EmbeddedArchiveMedia>,
  linkedMediaUrlForId: ((mediaId: string) => string) | undefined,
  avatarAssets: Map<string, string>
): string {
  if (message.reactionEvent) {
    return renderReactionEvent(message, avatarAssets);
  }
  if (message.objectStateEvent) {
    return renderObjectStateEvent(message, avatarAssets);
  }
  const body = renderHtmlMessageBody(message, embeddedMedia, linkedMediaUrlForId);
  const article = `<article class="message">
    <div class="message-head"><span class="author">${escapeHtml(message.author.name)}</span><time>${escapeHtml(message.timestamp.toISOString())}</time></div>
    ${renderReply(message)}
    <div class="body">${body}</div>
    ${renderReactions(message)}
  </article>`;
  return renderBubbleRow(message.direction, message.author, article, avatarAssets);
}

function renderHtmlMessageBody(
  message: ChatArchiveTranscriptMessage,
  embeddedMedia: Map<string, EmbeddedArchiveMedia>,
  linkedMediaUrlForId: ((mediaId: string) => string) | undefined
): string {
  const blocks = message.text
    ? [linkify(escapeHtml(message.text))]
    : message.media.length === 0
      ? [`<span class="message-kind">${escapeHtml(message.typeLabel)}</span>`]
      : [];
  if (message.objectView) {
    blocks.push(renderObjectViewHtml(message));
  }
  for (const media of mediaForMessage(message)) {
    blocks.push(renderHtmlMedia(media, embeddedMedia.get(media.id), linkedMediaUrlForId));
  }
  return blocks.join('\n');
}

function renderPdfMessage(
  message: ChatArchiveTranscriptMessage,
  embeddedMedia: Map<string, EmbeddedArchiveMedia>,
  avatarAssets: Map<string, string>
): string {
  if (message.reactionEvent) {
    return renderReactionEvent(message, avatarAssets);
  }
  if (message.objectStateEvent) {
    return renderObjectStateEvent(message, avatarAssets);
  }
  const body = renderPdfMessageBody(message, embeddedMedia);
  const article = `<article class="message">
    <div class="message-head"><span class="author">${escapeHtml(message.author.name)}</span><time>${escapeHtml(message.timestamp.toISOString())}</time></div>
    ${renderReply(message)}
    <div class="body">${body}</div>
    ${renderReactions(message)}
  </article>`;
  return renderBubbleRow(message.direction, message.author, article, avatarAssets);
}

function renderPdfMessageBody(message: ChatArchiveTranscriptMessage, embeddedMedia: Map<string, EmbeddedArchiveMedia>): string {
  const blocks = message.text
    ? [linkify(escapeHtml(message.text))]
    : message.media.length === 0
      ? [`<span class="message-kind">${escapeHtml(message.typeLabel)}</span>`]
      : [];
  if (message.objectView) {
    blocks.push(renderObjectViewHtml(message));
  }
  for (const media of mediaForMessage(message)) {
    blocks.push(renderPdfMedia(media, embeddedMedia.get(media.id)));
  }
  return blocks.join('\n');
}

function renderReply(message: ChatArchiveTranscriptMessage): string {
  if (!message.reply) {
    return '';
  }
  const author = message.reply.author?.name ?? 'Original message';
  return `<div class="quote">
    <div class="quote-author">${escapeHtml(author)}</div>
    <div class="quote-text">${escapeHtml(replyText(message.reply))}</div>
  </div>`;
}

function renderReactionEvent(message: ChatArchiveTranscriptMessage, avatarAssets: Map<string, string>): string {
  const event = message.reactionEvent;
  if (!event) {
    return '';
  }
  const targetText = event.target.text
    || (event.target.hasMedia ? `Attachment · ${event.target.typeLabel}` : event.target.typeLabel);
  const article = `<article class="message">
    <div class="reaction-event-lead">${escapeHtml(event.reactor.name)} reacted to:</div>
    <div class="quote">
      <div class="quote-author">${escapeHtml(event.target.author.name)}</div>
      <div class="quote-text">${escapeHtml(targetText)}</div>
    </div>
    <div class="reaction-event-emoji">${escapeHtml(event.emoji)}</div>
  </article>`;
  return renderBubbleRow('system', event.reactor, article, avatarAssets);
}

function renderObjectStateEvent(message: ChatArchiveTranscriptMessage, avatarAssets: Map<string, string>): string {
  const event = message.objectStateEvent;
  if (!event) {
    return '';
  }
  const targetText = event.target.text
    || (event.target.hasMedia ? `Attachment · ${event.target.typeLabel}` : event.target.typeLabel);
  const article = `<article class="message">
    <div class="reaction-event-lead">${escapeHtml(event.actor.name)} ${escapeHtml(objectStateEventAction(message))}:</div>
    <div class="quote">
      <div class="quote-author">${escapeHtml(event.target.author.name)}</div>
      <div class="quote-text">${escapeHtml(targetText)}</div>
    </div>
    <div class="object-event-value">${escapeHtml(message.text)}</div>
  </article>`;
  return renderBubbleRow('system', event.actor, article, avatarAssets);
}

function objectStateEventAction(message: ChatArchiveTranscriptMessage): string {
  switch (message.objectStateEvent?.event.eventKind) {
    case 'POLL_VOTE':
      switch (message.objectStateEvent.pollTransition) {
        case 'changed':
          return 'changed their vote on';
        case 'cleared':
          return 'cleared a vote on';
        default:
          return 'voted on';
      }
    case 'EVENT_RESPONSE':
      return 'responded to';
    case 'LIVE_LOCATION':
      return 'updated a live location in';
    default:
      return 'updated';
  }
}

function renderObjectViewText(message: ChatArchiveTranscriptMessage): string {
  const view = message.objectView;
  if (!view) {
    return '';
  }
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
    case 'unsupported':
      return `\n  Unsupported WhatsApp object: ${view.detectedType}`;
  }
}

function renderObjectViewHtml(message: ChatArchiveTranscriptMessage): string {
  const view = message.objectView;
  if (!view) {
    return '';
  }
  switch (view.kind) {
    case 'poll': {
      const options = view.options.map((option) => {
        const voters = option.voters.map((voter) => voter.displayName ?? voter.wid).join(', ');
        return `<div class="object-option"${voters ? ` title="${escapeHtml(voters)}"` : ''}><span>${option.ordinal}. ${escapeHtml(option.name)}</span><strong>${option.voteCount}</strong></div>`;
      }).join('');
      const selectionRule = view.selectableOptionsCount === 1
        ? 'Choose one option'
        : view.selectableOptionsCount > 1
          ? `Choose up to ${view.selectableOptionsCount}`
          : 'Multiple selections allowed';
      return `<section class="object-card">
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
    case 'unsupported':
      return `<section class="object-card"><div class="object-title">Unsupported WhatsApp object</div><div class="meta">${escapeHtml(view.detectedType)}</div></section>`;
  }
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
  if (avatarClass) {
    return `<span class="avatar avatar-image ${avatarClass}" role="img" aria-label="${escapeHtml(`${identity.name} profile picture`)}"></span>`;
  }
  const initial = Array.from(identity.name.trim())[0]?.toLocaleUpperCase() ?? '?';
  return `<span class="avatar avatar-fallback" aria-label="${escapeHtml(identity.name)}">${escapeHtml(initial)}</span>`;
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
    if (!isSafeAvatarDataUrl(url) || embeddedCharacters + url.length > MAX_EMBEDDED_AVATAR_DATA_URL_CHARS) {
      continue;
    }
    embeddedCharacters += url.length;
    assets.set(url, `archive-avatar-${assets.size}`);
  }
  return assets;
}

function isSafeAvatarDataUrl(value: string): boolean {
  return /^data:image\/(?:avif|bmp|gif|jpeg|png|webp);base64,[a-z0-9+/]*={0,2}$/i.test(value);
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

function renderReactions(message: ChatArchiveTranscriptMessage): string {
  if (message.reactions.length === 0) {
    return '';
  }
  const chips = message.reactions.map((reaction) => {
    const reactors = reaction.reactors.map(identityName).join(', ');
    return `<span class="reaction" title="${escapeHtml(reactors)}"><span class="reaction-emoji">${escapeHtml(reaction.emoji)}</span> ${reaction.reactors.length}</span>`;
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

function renderHtmlMedia(
  media: ChatArchiveMediaSummary,
  embedded: EmbeddedArchiveMedia | undefined,
  linkedMediaUrlForId: ((mediaId: string) => string) | undefined
): string {
  const label = mediaDisplayName(media);
  const source = embedded?.dataUrl ?? (media.hasBinary ? linkedMediaUrlForId?.(media.id) : undefined);
  const mimeType = normalizedArchiveMediaMimeType(embedded?.mimeType ?? media.mimeType);
  const anchorId = archiveMediaAnchorId(media.id);
  if (!source) {
    const availability = media.hasBinary
      ? 'Attachment retained; omitted from this export to keep it a manageable size.'
      : 'Attachment not retained.';
    return `<div class="meta" id="${escapeHtml(anchorId)}">${escapeHtml(label)}<div>${escapeHtml(availability)}</div></div>`;
  }
  if (isSafeInlineArchiveMediaMimeType(mimeType) && mimeType.startsWith('image/')) {
    return `<figure class="media-preview" id="${escapeHtml(anchorId)}">
      <img loading="lazy" decoding="async" src="${escapeHtml(source)}" alt="${escapeHtml(label)}">
    </figure>`;
  }
  if (isSafeInlineArchiveMediaMimeType(mimeType) && mimeType.startsWith('video/')) {
    return `<figure class="media-preview" id="${escapeHtml(anchorId)}">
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
  newestMessagePage: ReadonlyMap<ChatArchiveTranscriptMessage, number>,
  oldestMessagePage: ReadonlyMap<ChatArchiveTranscriptMessage, number>
): string {
  const newestPage = newestMessagePage.get(entry.message) ?? 1;
  const oldestPage = oldestMessagePage.get(entry.message) ?? 1;
  return `<article class="media-item">
    <div class="message-head"><span class="author">${escapeHtml(entry.message.author.name)}</span><time>${escapeHtml(entry.message.timestamp.toISOString())}</time></div>
    <div>${escapeHtml(mediaDisplayName(entry.media))}</div>
    <div><a class="media-conversation-link" href="#archive-view-message-newest-page-${newestPage}" data-archive-newest-page="${newestPage}" data-archive-oldest-page="${oldestPage}">Show messages · Page ${newestPage}</a></div>
    ${entry.message.text ? `<div class="meta">Caption: ${escapeHtml(entry.message.text)}</div>` : ''}
  </article>`;
}

function archiveMediaAnchorId(mediaId: string): string {
  return `archive-media-${encodeURIComponent(mediaId)}`;
}

interface ChatArchiveMediaItem {
  message: ChatArchiveTranscriptMessage;
  media: ChatArchiveMediaSummary;
}

function collectMediaItems(messages: ChatArchiveTranscriptMessage[]): ChatArchiveMediaItem[] {
  return messages.flatMap((message) => mediaForMessage(message).map((media) => ({ message, media })));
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
      format: 'A4',
      printBackground: true,
      margin: {
        top: '16mm',
        right: '14mm',
        bottom: '16mm',
        left: '14mm'
      }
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
  return configured && configured.length > 0
    ? configured
    : ['--no-sandbox', '--disable-setuid-sandbox', '--disable-dev-shm-usage'];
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

function linkify(value: string): string {
  return value.replace(/\bhttps?:\/\/[^\s<]+/gi, (url) =>
    `<a href="${escapeHtml(url)}" target="_blank" rel="noreferrer">${escapeHtml(url)}</a>`
  );
}
