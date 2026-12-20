import { createHash } from 'node:crypto';
import { logger } from '../logging/logger';
import { formatPrivateDeliveryFallbackText } from '../transport/privateDeliveryFallback';
import { splitTransportText, transportIdempotencyKeyForPart } from '../transport/textChunking';
import {
  mentionsFromWids,
  parseNormalizedMessagePayload,
  quotedMessageIdFromQuotePolicy,
  type DownloadedMedia,
  type NormalizedMessage,
  type NormalizedMessagePayload,
  type OutboundSendResult,
  type ScheduledEventInput,
  type SendDocumentOptions,
  type SendMediaOptions,
  type SendPollConfig,
  type SendTextOptions,
  type TransportAdapter,
  type TransportFile
} from '../transport/transportTypes';
import type { ChatArchiveService } from './chatArchiveService';
import type { ChatEventPublisher } from '../chatEvents/chatEvents';
import { archiveLiveMessage } from '../chatEvents/liveArchive';

export interface ChatArchiveTransportOptions {
  archive: ChatArchiveService;
  chatEvents?: Pick<ChatEventPublisher, 'publish'>;
  now?: (() => Date) | undefined;
}

type CapturableSendMethod =
  | 'sendText'
  | 'sendPoll'
  | 'sendMedia'
  | 'sendDocument'
  | 'sendScheduledEvent';

const CAPTURABLE_SEND_METHODS = new Set<CapturableSendMethod>([
  'sendText',
  'sendPoll',
  'sendMedia',
  'sendDocument',
  'sendScheduledEvent'
]);

export function createChatArchiveTransport(
  transport: TransportAdapter,
  options: ChatArchiveTransportOptions
): TransportAdapter {
  const capture = new ChatArchiveTransportCapture(transport, options);
  return new Proxy(transport, {
    get(target, property) {
      if (typeof property === 'string' && CAPTURABLE_SEND_METHODS.has(property as CapturableSendMethod)) {
        return capture[property as CapturableSendMethod].bind(capture);
      }
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
}

class ChatArchiveTransportCapture {
  private botWid: string | undefined;

  constructor(
    private readonly transport: TransportAdapter,
    private readonly options: ChatArchiveTransportOptions
  ) {}

  async sendText(chatId: string, text: string, sendOptions?: SendTextOptions): Promise<OutboundSendResult> {
    if (sendOptions?.sensitiveContent) return this.transport.sendText(chatId, text, sendOptions);
    let lastResult: OutboundSendResult = {};
    const chunks = splitTransportText(text);
    for (const [index, chunk] of chunks.entries()) {
      const chunkKey = chunks.length > 1
        ? transportIdempotencyKeyForPart(sendOptions?.idempotencyKey, `chunk:${index}`)
        : sendOptions?.idempotencyKey;
      const chunkOptions = chunkKey && chunkKey !== sendOptions?.idempotencyKey
        ? { ...sendOptions, idempotencyKey: chunkKey }
        : sendOptions;
      lastResult = await this.transport.sendText(chatId, chunk, chunkOptions);
      const delivery = outboundDelivery(lastResult, chatId, chunk, chunkOptions?.mentionedWids);
      const quote = deliveredQuote(lastResult, chunkOptions);
      await this.capture(lastResult, {
        chatId: delivery.chatId,
        type: 'chat',
        body: delivery.body,
        hasMedia: false,
        privacy: NOT_VIEW_ONCE,
        mentions: mentionsFromWids(delivery.mentionedWids, delivery.body),
        ...(quote ? { replyTo: { messageId: quote } } : {})
      });
    }
    return lastResult;
  }

  async sendPoll(
    chatId: string,
    question: string,
    pollOptions: string[],
    config?: SendPollConfig
  ): Promise<OutboundSendResult> {
    const result = await this.transport.sendPoll(chatId, question, pollOptions, config);
    const normalizedOptions = numberPollOptions(pollOptions);
    await this.capture(result, {
      chatId: outboundChatId(result, chatId),
      type: 'poll_creation',
      body: question,
      payload: parseNormalizedMessagePayload({
        version: 1,
        kind: 'poll',
        poll: {
          question: question.trim(),
          options: normalizedOptions.map((name, index) => ({
            id: createHash('sha256').update(name).digest('hex'),
            name,
            ordinal: index + 1
          })),
          selectableOptionsCount: config?.allowMultipleAnswers ? 0 : 1,
          allowAddOption: false,
          hideParticipantName: false
        }
      }),
      hasMedia: false,
      privacy: NOT_VIEW_ONCE,
      mentions: []
    });
    return result;
  }

  async sendMedia(
    chatId: string,
    file: TransportFile,
    sendOptions?: SendMediaOptions
  ): Promise<OutboundSendResult> {
    const result = await this.transport.sendMedia(chatId, file, sendOptions);
    const type = mediaMessageType(file.mimeType);
    await this.captureMedia(result, chatId, file, sendOptions,
      sendOptions?.sticker ? 'sticker' : type === 'audio' && sendOptions?.voice ? 'ptt' : type);
    return result;
  }

  async sendDocument(
    chatId: string,
    file: TransportFile,
    sendOptions?: SendDocumentOptions
  ): Promise<OutboundSendResult> {
    const result = await this.transport.sendDocument(chatId, file, sendOptions);
    await this.captureMedia(result, chatId, file, sendOptions, 'document');
    return result;
  }

  async sendScheduledEvent(...input: Parameters<TransportAdapter['sendScheduledEvent']>): Promise<OutboundSendResult | null> {
    const [chatId, event] = input;
    const result = await this.transport.sendScheduledEvent(...input);
    if (result) {
      await this.capture(result, {
        chatId: outboundChatId(result, chatId),
        type: 'scheduled_event_creation',
        body: event.title,
        payload: scheduledEventPayload(event),
        hasMedia: false,
        privacy: NOT_VIEW_ONCE,
        mentions: []
      });
    }
    return result;
  }

  private async captureMedia(
    result: OutboundSendResult,
    requestedChatId: string,
    file: TransportFile,
    sendOptions: SendMediaOptions | SendDocumentOptions | undefined,
    type: string
  ): Promise<void> {
    const caption = sendOptions?.caption ?? '';
    const delivery = outboundDelivery(result, requestedChatId, caption, sendOptions?.mentionedWids);
    const quote = deliveredQuote(result, sendOptions);
    await this.capture(result, {
      chatId: delivery.chatId,
      type,
      body: delivery.body,
      hasMedia: true,
      // Record view-once for history sharing. The daemon ignores this option on non-PTT audio.
      privacy: { viewOnce: type !== 'audio' && !!sendOptions && 'viewOnce' in sendOptions && sendOptions.viewOnce === true },
      media: {
        filename: file.filename,
        mimeType: file.mimeType,
        ...(file.buffer ? { sizeBytes: file.buffer.length } : {})
      },
      mediaMimeType: file.mimeType,
      mentions: mentionsFromWids(delivery.mentionedWids, delivery.body),
      ...(quote ? { replyTo: { messageId: quote } } : {})
    }, async (messageId) => {
      if (file.buffer) {
        return {
          filename: file.filename,
          mimeType: file.mimeType,
          buffer: file.buffer
        };
      }
      return this.transport.downloadMedia(messageId);
    });
  }

  private async capture(
    result: OutboundSendResult,
    observation: Omit<NormalizedMessage, 'id' | 'authorWid' | 'senderWid' | 'fromMe' | 'timestamp' | 'links' | 'context'>,
    downloadMedia?: (messageId: string) => Promise<DownloadedMedia | null>
  ): Promise<void> {
    const messageId = result.messageId?.trim();
    if (!messageId) {
      logger.warn({ chatId: observation.chatId, type: observation.type }, 'Unable to archive outbound WhatsApp payload without a message id');
      return;
    }
    try {
      const botWid = await this.currentBotWid();
      const message: NormalizedMessage = {
        ...observation,
        id: messageId,
        authorWid: botWid,
        senderWid: botWid,
        fromMe: true,
        timestamp: this.options.now?.() ?? new Date(),
        links: [],
        context: observation.chatId.endsWith('@g.us') ? 'group' : 'private'
      };
      await archiveLiveMessage(
        this.options.archive,
        message,
        {
          ...(downloadMedia ? { downloadMedia } : {}),
          ...(this.transport.downloadProfilePicture
            ? {
                downloadProfilePicture: (wid) =>
                  this.transport.downloadProfilePicture?.(wid) ?? Promise.resolve(null)
              }
            : {})
        },
        this.options.chatEvents
      );
    } catch (error) {
      logger.warn({
        error,
        messageId,
        chatId: observation.chatId,
        type: observation.type
      }, 'Unable to archive successful outbound WhatsApp payload');
    }
  }

  private async currentBotWid(): Promise<string> {
    if (!this.botWid) {
      this.botWid = await this.transport.getCurrentBotWid();
    }
    return this.botWid;
  }
}

/** Text, polls and events cannot be sent view-once. */
const NOT_VIEW_ONCE = { viewOnce: false } as const;

function outboundChatId(result: OutboundSendResult, requestedChatId: string): string {
  return result.deliveryChatId ??
    result.privateDeliveryFallback?.chatId ??
    result.remoteChatId ??
    requestedChatId;
}

function outboundDelivery(
  result: OutboundSendResult,
  requestedChatId: string,
  body: string,
  mentionedWids: readonly string[] = []
): { chatId: string; body: string; mentionedWids: string[] } {
  const fallback = result.privateDeliveryFallback;
  return fallback
    ? {
        chatId: fallback.chatId,
        body: formatPrivateDeliveryFallbackText(body, fallback.mentionedWids),
        mentionedWids: fallback.mentionedWids
      }
    : {
        chatId: outboundChatId(result, requestedChatId),
        body,
        mentionedWids: [...mentionedWids]
      };
}

function deliveredQuote(result: OutboundSendResult, options?: SendTextOptions): string | undefined {
  if ('quoteDropped' in result && result.quoteDropped === true) return undefined;
  return options?.quotePolicy ? quotedMessageIdFromQuotePolicy(options.quotePolicy) : options?.quotedMessageId;
}

function mediaMessageType(mimeType: string): string {
  if (mimeType.startsWith('image/')) {
    return 'image';
  }
  if (mimeType.startsWith('video/')) {
    return 'video';
  }
  if (mimeType.startsWith('audio/')) {
    return 'audio';
  }
  return 'document';
}

function scheduledEventPayload(event: ScheduledEventInput): NormalizedMessagePayload {
  return parseNormalizedMessagePayload({
    version: 1,
    kind: 'event',
    event: {
      title: event.title,
      ...(event.description ? { description: event.description } : {}),
      ...(event.location ? { location: { name: event.location } } : {}),
      startsAt: event.startsAt.toISOString(),
      ...(event.endsAt ? { endsAt: event.endsAt.toISOString() } : {}),
      cancelled: false,
      extraGuestsAllowed: false
    }
  });
}

function numberPollOptions(options: string[]): string[] {
  return options.map((option, index) => {
    const trimmed = option.trim();
    return /^\d+[).:-]\s+/.test(trimmed) ? trimmed : `${index + 1}) ${trimmed}`;
  });
}
