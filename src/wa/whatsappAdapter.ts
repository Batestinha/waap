import { readFile } from 'node:fs/promises';
import type { AppConfig } from '../config';
import { logger } from '../logger';
import { createWhatsappClient } from './clientFactory';
import { normalizeWhatsAppMessage } from './normalizer';
import { normalizePollVote } from './pollVoteNormalizer';
import type {
  DownloadedMedia,
  GroupCapabilities,
  GroupParticipant,
  KnownContact,
  KnownGroup,
  OutboundSendResult,
  PollCharacterLimits,
  PollContentValidation,
  PollVoteUpdate,
  ScheduledEventInput,
  SendPollConfig,
  SendTextOptions,
  TransportAdapter,
  TransportEventHandlers,
  TransportFile
} from './transportTypes';

type WhatsappClientLike = {
  initialize(): Promise<void>;
  destroy(): Promise<void>;
  on(event: string, listener: (...args: any[]) => void): void;
  sendMessage(chatId: string, content: unknown, options?: Record<string, unknown>): Promise<any>;
  getChats(): Promise<any[]>;
  getContacts?(): Promise<any[]>;
  getContactLidAndPhone?(userIds: string | string[]): Promise<Array<{ lid?: string; pn?: string }>>;
  getChatById(chatId: string): Promise<any>;
  getContactById?(contactId: string): Promise<any>;
  getPollVotes?(messageId: string): Promise<any[]>;
  pupPage?: {
    evaluate<T>(pageFunction: (...args: any[]) => T | Promise<T>, ...args: any[]): Promise<T>;
  };
  info?: {
    wid?: {
      _serialized?: string;
      user?: string;
    };
  };
};

const DEFAULT_MESSAGE_CACHE_LIMIT = 500;

interface WhatsappWebJsAdapterOptions {
  messageCacheLimit?: number | undefined;
}

export class WhatsappWebJsAdapter implements TransportAdapter {
  private client: WhatsappClientLike | undefined;
  private handlers: TransportEventHandlers = {};
  private readonly messageCache = new Map<string, any>();
  private pollCharacterLimits: PollCharacterLimits | undefined;
  private readonly messageCacheLimit: number;

  constructor(
    private readonly config: AppConfig,
    options: WhatsappWebJsAdapterOptions = {}
  ) {
    this.messageCacheLimit = normalizeMessageCacheLimit(options.messageCacheLimit);
  }

  async start(handlers: TransportEventHandlers): Promise<void> {
    this.handlers = handlers;
    this.client = createWhatsappClient(this.config) as WhatsappClientLike;

    this.client.on('qr', (qr: string) => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const qrcode = require('qrcode-terminal') as { generate(value: string, options?: Record<string, unknown>): void };
      qrcode.generate(qr, { small: true });
      logger.info('WhatsApp QR received. Scan it with the dedicated bot account.');
    });

    this.client.on('code', (code: string) => {
      logger.info({ code }, 'WhatsApp pairing code received. Enter it from the dedicated bot account linked-devices screen.');
    });

    this.client.on('authenticated', () => {
      logger.info('WhatsApp client authenticated');
    });

    this.client.on('ready', () => {
      return this.runEventHandler('ready', async () => {
        const botWid = await this.getCurrentBotWid();
        logger.info({ botWid }, 'WhatsApp client ready');
        await this.handlers.onReady?.(botWid);
      });
    });

    this.client.on('disconnected', (reason: string) => {
      return this.runEventHandler('disconnected', async () => {
        logger.warn({ reason }, 'WhatsApp client disconnected');
        await this.handlers.onDisconnected?.(reason);
      });
    });

    this.client.on('message', (message: any) => {
      return this.runEventHandler('message', async () => {
        const normalized = await this.normalizeMessage(message);
        this.cacheMessage(normalized.id, message);
        await this.handlers.onMessage?.(normalized);
      });
    });

    this.client.on('message_create', (message: any) => {
      return this.runEventHandler('message_create', async () => {
        const normalized = await this.normalizeMessage(message);
        this.cacheMessage(normalized.id, message);
        if (normalized.fromMe) {
          await this.handlers.onMessage?.(normalized);
        }
      });
    });

    this.client.on('vote_update', (vote: any) => {
      return this.runEventHandler('vote_update', async () => {
        const normalizedVote = normalizePollVote(vote);
        if (normalizedVote) {
          await this.handlers.onPollVote?.(normalizedVote);
        }
      });
    });

    await this.client.initialize();
  }

  async stop(): Promise<void> {
    await this.client?.destroy();
    this.client = undefined;
  }

  async sendText(chatId: string, text: string, options?: SendTextOptions): Promise<OutboundSendResult> {
    const sent = await this.requireClient().sendMessage(chatId, text, {
      quotedMessageId: options?.quotedMessageId
    });
    return { messageId: sent?.id?._serialized };
  }

  async sendPoll(chatId: string, question: string, options: string[], config?: SendPollConfig): Promise<OutboundSendResult> {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const wwebjs = require('whatsapp-web.js') as { Poll?: new (...args: any[]) => unknown };
    const numberedOptions = numberPollOptions(options);
    const pollContent = wwebjs.Poll
      ? new wwebjs.Poll(question, numberedOptions, {
          allowMultipleAnswers: config?.allowMultipleAnswers
        })
      : `${question}\n\n${numberedOptions.join('\n')}`;
    const sent = await this.requireClient().sendMessage(chatId, pollContent);
    return { messageId: sent?.id?._serialized };
  }

  async validatePollContent(question: string, options: string[]): Promise<PollContentValidation> {
    const limits = await this.getPollCharacterLimits();
    return {
      titleFits: fitsCharacterLimit(question, limits.titleMaxCharacters),
      optionsFit: options.every((option) => fitsCharacterLimit(option, limits.optionMaxCharacters)),
      limits
    };
  }

  async getPollVotes(pollWaMsgId: string): Promise<PollVoteUpdate[]> {
    const client = this.requireClient();
    const votes = client.getPollVotes
      ? await client.getPollVotes(pollWaMsgId)
      : await this.messageCache.get(pollWaMsgId)?.getPollVotes?.();
    if (!Array.isArray(votes)) {
      return [];
    }
    return votes.flatMap((vote) => {
      const normalized = normalizePollVote(vote);
      return normalized ? [normalized] : [];
    });
  }

  async sendDocument(chatId: string, file: TransportFile, options?: SendTextOptions): Promise<OutboundSendResult> {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const wwebjs = require('whatsapp-web.js') as {
      MessageMedia: new (mimeType: string, data: string, filename?: string) => unknown;
    };
    const buffer = file.buffer ?? (file.path ? await readFile(file.path) : undefined);
    if (!buffer) {
      throw new Error('sendDocument requires either an in-memory buffer or a file path.');
    }
    const media = new wwebjs.MessageMedia(file.mimeType, buffer.toString('base64'), file.filename);
    const sent = await this.requireClient().sendMessage(chatId, media, {
      sendMediaAsDocument: true,
      quotedMessageId: options?.quotedMessageId
    });
    return { messageId: sent?.id?._serialized };
  }

  async downloadMedia(messageId: string): Promise<DownloadedMedia | null> {
    const message = this.messageCache.get(messageId);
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

  async getCurrentBotWid(): Promise<string> {
    const wid = this.requireClient().info?.wid;
    return wid?._serialized ?? (wid?.user ? `${wid.user}@c.us` : '');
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
      logger.debug({ error, wid }, 'Unable to resolve WhatsApp contact aliases');
      return [wid];
    }
  }

  async getKnownGroups(): Promise<KnownGroup[]> {
    const chats = await this.requireClient().getChats();
    return chats
      .filter((chat) => Boolean(chat.isGroup))
      .map((chat) => ({
        chatId: chat.id?._serialized ?? chat.id?.id ?? '',
        displayName: chat.name ?? 'Unnamed group'
      }))
      .filter((group) => group.chatId.length > 0);
  }

  async getKnownContacts(): Promise<KnownContact[]> {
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
      logger.debug({ error, wid }, 'Unable to resolve WhatsApp contact');
      return false;
    }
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
    const botIsAdmin = Boolean(botParticipant?.isAdmin || botParticipant?.isSuperAdmin);

    return {
      botIsMember: Boolean(botParticipant),
      botIsAdmin,
      canSend: Boolean(botParticipant),
      canChangeInfo: botIsAdmin,
      canAddMembers: botIsAdmin,
      canRemoveMembers: botIsAdmin,
      canPromoteDemote: botIsAdmin
    };
  }

  async removeParticipant(chatId: string, participantWid: string): Promise<void> {
    const chat = await this.requireClient().getChatById(chatId);
    await chat.removeParticipants([participantWid]);
  }

  async setGroupMessagesAdminsOnly(chatId: string, enabled: boolean): Promise<void> {
    const chat = await this.requireClient().getChatById(chatId);
    await chat.setMessagesAdminsOnly(enabled);
  }

  async setGroupInfoAdminsOnly(chatId: string, enabled: boolean): Promise<void> {
    const chat = await this.requireClient().getChatById(chatId);
    await chat.setInfoAdminsOnly(enabled);
  }

  async revokeGroupInvite(chatId: string): Promise<string | null> {
    const chat = await this.requireClient().getChatById(chatId);
    if (!chat.revokeInvite) {
      return null;
    }
    return chat.revokeInvite();
  }

  async sendScheduledEvent(chatId: string, event: ScheduledEventInput): Promise<OutboundSendResult | null> {
    const chat = await this.requireClient().getChatById(chatId);
    if (chat?.sendScheduledEvent) {
      const sent = await chat.sendScheduledEvent(event);
      return { messageId: sent?.id?._serialized };
    }
    return this.sendText(chatId, formatScheduledEventFallback(event));
  }

  private requireClient(): WhatsappClientLike {
    if (!this.client) {
      throw new Error('WhatsApp client has not been started');
    }
    return this.client;
  }

  private async runEventHandler(event: string, handler: () => Promise<void>): Promise<void> {
    try {
      await handler();
    } catch (error) {
      logger.error({ error, event }, 'WhatsApp event handler failed');
    }
  }

  private async getPollCharacterLimits(): Promise<PollCharacterLimits> {
    if (this.pollCharacterLimits) {
      return this.pollCharacterLimits;
    }

    this.pollCharacterLimits = await this.detectPollCharacterLimits();
    return this.pollCharacterLimits;
  }

  private async detectPollCharacterLimits(): Promise<PollCharacterLimits> {
    const page = this.requireClient().pupPage;
    if (!page?.evaluate) {
      return {};
    }

    try {
      const detected = await page.evaluate(() => {
        const roots = [
          (globalThis as Record<string, any>).Store,
          (globalThis as Record<string, any>).WWebJS
        ].filter(Boolean);
        const titleNumbers: number[] = [];
        const optionNumbers: number[] = [];
        const visited = new Set<unknown>();

        const visit = (value: unknown, path: string, depth: number): void => {
          if (!value || depth > 5 || visited.has(value)) {
            return;
          }
          if (typeof value !== 'object' && typeof value !== 'function') {
            return;
          }
          visited.add(value);

          for (const [key, child] of Object.entries(value as Record<string, unknown>)) {
            const keyPath = `${path}.${key}`;
            const normalized = keyPath.toLowerCase();
            if (
              typeof child === 'number' &&
              Number.isSafeInteger(child) &&
              child > 0 &&
              child < 10_000 &&
              normalized.includes('poll') &&
              /(max|limit|length|chars?|characters?)/.test(normalized)
            ) {
              if (/(title|name|question)/.test(normalized)) {
                titleNumbers.push(child);
              }
              if (/(option|choice|answer)/.test(normalized)) {
                optionNumbers.push(child);
              }
            }
            if (
              child &&
              (typeof child === 'object' || typeof child === 'function') &&
              (normalized.includes('poll') || path.toLowerCase().includes('poll'))
            ) {
              visit(child, keyPath, depth + 1);
            }
          }
        };

        for (const root of roots) {
          visit(root, 'root', 0);
        }

        const pickSmallest = (values: number[]): number | undefined =>
          values.length > 0 ? Math.min(...values) : undefined;

        return {
          titleMaxCharacters: pickSmallest(titleNumbers),
          optionMaxCharacters: pickSmallest(optionNumbers)
        };
      });

      return compactPollCharacterLimits(detected);
    } catch (error) {
      logger.warn({ error }, 'Unable to detect WhatsApp poll character limits');
      return {};
    }
  }

  private async normalizeMessage(message: any) {
    return normalizeWhatsAppMessage(message, {
      currentBotWid: await this.getCurrentBotWid()
    });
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

function formatScheduledEventFallback(event: ScheduledEventInput): string {
  return [
    `Event: ${event.title}`,
    `Starts: ${event.startsAt.toISOString()} (${event.timezone})`,
    ...(event.endsAt ? [`Ends: ${event.endsAt.toISOString()} (${event.timezone})`] : []),
    ...(event.location ? [`Location: ${event.location}`] : []),
    ...(event.description ? ['', event.description] : [])
  ].join('\n');
}

function compactPollCharacterLimits(value: PollCharacterLimits): PollCharacterLimits {
  return {
    ...(typeof value.titleMaxCharacters === 'number' ? { titleMaxCharacters: value.titleMaxCharacters } : {}),
    ...(typeof value.optionMaxCharacters === 'number' ? { optionMaxCharacters: value.optionMaxCharacters } : {})
  };
}

function fitsCharacterLimit(value: string, maxCharacters: number | undefined): boolean {
  return maxCharacters === undefined || Array.from(value).length <= maxCharacters;
}

function unique(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.filter((value): value is string => Boolean(value)))];
}

function numberPollOptions(options: string[]): string[] {
  return options.map((option, index) => {
    const trimmed = option.trim();
    return /^\d+[).:-]\s+/.test(trimmed) ? trimmed : `${index + 1}) ${trimmed}`;
  });
}

function normalizeMessageCacheLimit(value: number | undefined): number {
  const requested = value ?? DEFAULT_MESSAGE_CACHE_LIMIT;
  if (!Number.isFinite(requested) || requested < 0) {
    return DEFAULT_MESSAGE_CACHE_LIMIT;
  }
  return Math.floor(requested);
}
