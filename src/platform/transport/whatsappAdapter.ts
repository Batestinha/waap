import { readFile } from 'node:fs/promises';
import type { AppConfig } from '../config/runtimeConfig';
import { logger } from '../logging/logger';
import { cleanupStaleChromiumProfileLocks, isChromiumProfileLockError } from './chromiumProfileLock';
import { createWhatsappClient, normalizePairingPhoneNumber } from './clientFactory';
import { normalizeWhatsAppMessage } from './normalizer';
import { normalizePollVote } from './pollVoteNormalizer';
import { qrCodeMatrix } from './qrCodeMatrix';
import type {
  ChatMessageFetchOptions,
  CommunityLinkedGroup,
  CreateCommunityOptions,
  CreateGroupOptions,
  CreatedCommunity,
  CreatedGroup,
  CreatedGroupParticipantResult,
  DownloadedMedia,
  GroupCapabilities,
  GroupMetadataSnapshot,
  GroupParticipant,
  JsonValue,
  KnownContact,
  KnownGroup,
  NormalizedMessage,
  NormalizedParticipantChangeEvent,
  OutboundSendResult,
  PollCharacterLimits,
  PollContentValidation,
  PollVoteUpdate,
  ScheduledEventInput,
  SendPollConfig,
  SendTextOptions,
  TransportAdapter,
  TransportEventHandlers,
  TransportFile,
  TransportQrCode
} from './transportTypes';

type WhatsappClientLike = {
  initialize(): Promise<void>;
  destroy(): Promise<void>;
  logout?(): Promise<void>;
  on(event: string, listener: (...args: any[]) => void): void;
  requestPairingCode?(phoneNumber: string, showNotification?: boolean, intervalMs?: number): Promise<string>;
  sendMessage(chatId: string, content: unknown, options?: Record<string, unknown>): Promise<any>;
  createGroup?(title: string, participants?: string[], options?: CreateGroupOptions): Promise<any>;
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

type PairingCodePageResult = {
  ok: true;
  code: string;
} | {
  ok: false;
  error: SerializedPageError;
};

interface SerializedPageError {
  name?: string | undefined;
  message?: string | undefined;
  string?: string | undefined;
  typeName?: string | undefined;
  typeText?: string | undefined;
  typeCode?: number | string | undefined;
}

type CommunityIqPageResult<T> = {
  ok: true;
  value: T;
} | {
  ok: false;
  error: SerializedPageError;
};

interface CommunityLinkedGroupPageResult {
  chatId: string;
  displayName?: string | undefined;
  participantCount?: number | undefined;
}

interface CreatedCommunityPageResult {
  chatId: string;
  title?: string | undefined;
  description?: string | undefined;
  announcementGroupChatId?: string | undefined;
}

interface WhatsappWebJsAdapterOptions {
  messageCacheLimit?: number | undefined;
  createClient?: ((config: AppConfig) => WhatsappClientLike) | undefined;
}

export class WhatsappWebJsAdapter implements TransportAdapter {
  private client: WhatsappClientLike | undefined;
  private handlers: TransportEventHandlers = {};
  private readonly messageCache = new Map<string, any>();
  private pollCharacterLimits: PollCharacterLimits | undefined;
  private readonly messageCacheLimit: number;
  private readonly createClient: (config: AppConfig) => WhatsappClientLike;
  private pairingCodeRequest: Promise<void> | undefined;
  private lastPairingCodeRequestAt = 0;

  constructor(
    private readonly config: AppConfig,
    options: WhatsappWebJsAdapterOptions = {}
  ) {
    this.messageCacheLimit = normalizeMessageCacheLimit(options.messageCacheLimit);
    this.createClient = options.createClient ?? ((config) => createWhatsappClient(config) as WhatsappClientLike);
  }

  async start(handlers: TransportEventHandlers): Promise<void> {
    this.handlers = handlers;
    this.client = this.createRegisteredClient();
    await this.initializeClientWithRetry();
  }

  private createRegisteredClient(): WhatsappClientLike {
    const client = this.createClient(this.config);
    this.registerClientEventHandlers(client);
    return client;
  }

  private registerClientEventHandlers(client: WhatsappClientLike): void {
    client.on('qr', (qr: string) => {
      // eslint-disable-next-line @typescript-eslint/no-var-requires
      const qrcode = require('qrcode-terminal') as { generate(value: string, options?: Record<string, unknown>): void };
      qrcode.generate(qr, { small: true });
      return this.runEventHandler('qr', async () => {
        logger.info('WhatsApp QR received. Scan it with the dedicated WhatsApp session.');
        await this.handlers.onQrCode?.(transportQrCode(qr));
      });
    });

    client.on('code', (code: string) => {
      return this.runEventHandler('code', async () => {
        logger.info({ code }, 'WhatsApp pairing code received. Enter it from the dedicated WhatsApp session linked-devices screen.');
        await this.handlers.onPairingCode?.(code);
      });
    });

    client.on('authenticated', () => {
      logger.info('WhatsApp client authenticated');
    });

    client.on('ready', () => {
      return this.runEventHandler('ready', async () => {
        const botWid = await this.getCurrentBotWid();
        logger.info({ botWid }, 'WhatsApp client ready');
        await this.handlers.onReady?.(botWid);
      });
    });

    client.on('disconnected', (reason: string) => {
      return this.runEventHandler('disconnected', async () => {
        logger.warn({ reason }, 'WhatsApp client disconnected');
        await this.handlers.onDisconnected?.(reason);
      });
    });

    client.on('message', (message: any) => {
      return this.runEventHandler('message', async () => {
        const normalized = await this.normalizeMessage(message);
        this.cacheMessage(normalized.id, message);
        await this.handlers.onMessage?.(normalized);
      });
    });

    client.on('message_create', (message: any) => {
      return this.runEventHandler('message_create', async () => {
        const normalized = await this.normalizeMessage(message);
        this.cacheMessage(normalized.id, message);
        if (normalized.fromMe) {
          await this.handlers.onMessage?.(normalized);
        }
      });
    });

    client.on('vote_update', (vote: any) => {
      return this.runEventHandler('vote_update', async () => {
        const normalizedVote = normalizePollVote(vote);
        if (normalizedVote) {
          await this.handlers.onPollVote?.(normalizedVote);
        }
      });
    });

    for (const eventName of ['group_join', 'group_leave', 'group_admin_changed', 'group_membership_request']) {
      client.on(eventName, (event: any) => {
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

  private async initializeClientWithRetry(): Promise<void> {
    try {
      await this.requireClient().initialize();
      return;
    } catch (error) {
      if (!this.shouldRetryAfterStaleProfileLock(error)) {
        throw error;
      }

      const cleanup = await cleanupStaleChromiumProfileLocks(this.config);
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
      await this.destroyFailedClientBeforeRetry();
      this.client = this.createRegisteredClient();
      await this.requireClient().initialize();
    }
  }

  async requestPairingCode(phoneNumberInput?: string, showNotification?: boolean, intervalMs?: number): Promise<void> {
    if (this.pairingCodeRequest) {
      return this.pairingCodeRequest;
    }

    const phoneNumber = normalizePairingPhoneNumber(phoneNumberInput ?? this.config.WA_PAIRING_PHONE_NUMBER);
    if (!phoneNumber) {
      await this.reportPairingCodeRequestFailure(
        new Error('A pairing phone number is required before requesting a WhatsApp pairing code.')
      );
      return;
    }

    const cooldownMs = pairingCodeCooldownMs(intervalMs ?? this.config.WA_PAIRING_CODE_INTERVAL_MS);
    const nextAllowedAt = this.lastPairingCodeRequestAt + cooldownMs;
    const now = Date.now();
    if (this.lastPairingCodeRequestAt > 0 && now < nextAllowedAt) {
      await this.reportPairingCodeRequestFailure(
        new Error(`A WhatsApp pairing code was already requested. Wait ${Math.ceil((nextAllowedAt - now) / 1000)} seconds before requesting another code.`)
      );
      return;
    }

    this.lastPairingCodeRequestAt = now;
    this.pairingCodeRequest = this.requestPairingCodeOnce(phoneNumber, showNotification ?? this.config.WA_PAIRING_CODE_SHOW_NOTIFICATION, cooldownMs)
      .finally(() => {
        this.pairingCodeRequest = undefined;
      });
    return this.pairingCodeRequest;
  }

  private async requestPairingCodeOnce(phoneNumber: string, showNotification: boolean, intervalMs: number): Promise<void> {
    const client = this.requireClient();
    try {
      if (client.requestPairingCode) {
        await client.requestPairingCode(
          phoneNumber,
          showNotification,
          intervalMs
        );
        return;
      }

      if (client.pupPage?.evaluate) {
        const code = await this.requestPairingCodeFromPage(client, phoneNumber, showNotification);
        logger.info({ code }, 'WhatsApp pairing code received. Enter it from the dedicated WhatsApp session linked-devices screen.');
        await this.handlers.onPairingCode?.(code);
        return;
      }

      await this.reportPairingCodeRequestFailure(
        new Error('Installed whatsapp-web.js version does not expose requestPairingCode.')
      );
    } catch (error) {
      await this.reportPairingCodeRequestFailure(error);
    }
  }

  private async requestPairingCodeFromPage(client: WhatsappClientLike, phoneNumber: string, showNotification: boolean): Promise<string> {
    const result = await client.pupPage!.evaluate<PairingCodePageResult>(
      async (phoneNumber: string, showNotification: boolean) => {
        const serializeError = (error: any): SerializedPageError => ({
          name: typeof error?.name === 'string' ? error.name : undefined,
          message: typeof error?.message === 'string' ? error.message : undefined,
          string: String(error),
          typeName: typeof error?.type?.name === 'string' ? error.type.name : undefined,
          typeText: typeof error?.type?.value?.text === 'string' ? error.type.value.text : undefined,
          typeCode: typeof error?.type?.value?.code === 'number' || typeof error?.type?.value?.code === 'string'
            ? error.type.value.code
            : undefined
        });

        try {
          const scope = globalThis as Record<string, any>;
          const requireModule = typeof scope.require === 'function'
            ? (name: string) => scope.require(name)
            : undefined;
          const resolvePairing = () => {
            const authStore = scope.AuthStore as Record<string, any> | undefined;
            return authStore?.PairingCodeLinkUtils ?? requireModule?.('WAWebAltDeviceLinkingApi');
          };
          let readyPairing = resolvePairing();
          const startedAt = Date.now();
          while (!readyPairing && Date.now() - startedAt < 15000) {
            await new Promise((resolve) => setTimeout(resolve, 250));
            readyPairing = resolvePairing();
          }
          if (!readyPairing) {
            throw new Error('WhatsApp pairing API is not available.');
          }

          if (scope.codeInterval) {
            clearInterval(scope.codeInterval);
            scope.codeInterval = undefined;
          }
          readyPairing.setPairingType('ALT_DEVICE_LINKING');
          await readyPairing.initializeAltDeviceLinking();
          const code = await readyPairing.startAltLinkingFlow(phoneNumber, showNotification);
          return { ok: true, code: String(code) };
        } catch (error) {
          return { ok: false, error: serializeError(error) };
        }
      },
      phoneNumber,
      this.config.WA_PAIRING_CODE_SHOW_NOTIFICATION
    );

    if (!result.ok) {
      throw new Error(formatPageError(result.error, 'WhatsApp rejected pairing code request'));
    }
    return result.code;
  }

  private async reportPairingCodeRequestFailure(error: unknown): Promise<void> {
    logger.warn({ error: describeError(error) }, 'WhatsApp pairing code request failed');
    await this.handlers.onPairingCodeError?.(errorMessage(error));
  }

  private shouldRetryAfterStaleProfileLock(error: unknown): boolean {
    return this.config.WA_AUTH_STRATEGY === 'local' && isChromiumProfileLockError(error);
  }

  private async destroyFailedClientBeforeRetry(): Promise<void> {
    try {
      await this.client?.destroy();
    } catch (error) {
      logger.debug({ error }, 'Unable to destroy failed WhatsApp client before retry');
    } finally {
      this.client = undefined;
    }
  }

  async stop(): Promise<void> {
    await this.client?.destroy();
    this.client = undefined;
  }

  async unpair(): Promise<void> {
    const client = this.requireClient();
    if (!client.logout) {
      throw new Error('Installed whatsapp-web.js version does not expose logout.');
    }
    await client.logout();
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
    const media = await this.messageMediaFromTransportFile(file, 'sendDocument');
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

  async deleteMessage(messageId: string): Promise<void> {
    const message = this.messageCache.get(messageId);
    if (!message) {
      throw new Error(`Transport cannot delete uncached message: ${messageId}`);
    }
    if (typeof message.delete !== 'function') {
      throw new Error('Transport method not supported by current whatsapp-web.js Message');
    }
    await message.delete(true);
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

  async getCommunityLinkedGroups(parentCommunityJid: string): Promise<CommunityLinkedGroup[]> {
    assertGroupJid(parentCommunityJid, "parentCommunityJid");
    const client = this.requireClient();
    const page = client.pupPage;
    if (!page?.evaluate) {
      throw new Error("Transport method not supported by current whatsapp-web.js Client: getCommunityLinkedGroups");
    }

    const result = await page.evaluate<CommunityIqPageResult<CommunityLinkedGroupPageResult[]>>(
      async (communityJid: string) => {
        const serializeError = (error: any): SerializedPageError => ({
          name: typeof error?.name === "string" ? error.name : undefined,
          message: typeof error?.message === "string" ? error.message : undefined,
          string: String(error),
          typeName: typeof error?.type?.name === "string" ? error.type.name : undefined,
          typeText: typeof error?.type?.value?.text === "string" ? error.type.value.text : undefined,
          typeCode: typeof error?.type?.value?.code === "number" || typeof error?.type?.value?.code === "string"
            ? error.type.value.code
            : undefined
        });

        try {
          const runtime = globalThis as Record<string, any>;
          const requireModule = runtime.require;
          if (typeof requireModule !== "function") {
            throw new Error("WhatsApp runtime module loader is unavailable.");
          }
          const wap = requireModule("WAWap");
          const sendIq = requireModule("WADeprecatedSendIq");
          if (typeof wap?.wap !== "function" || typeof sendIq?.deprecatedCastStanza !== "function") {
            throw new Error("WhatsApp community query modules are unavailable.");
          }
          const stanza = wap.wap("iq", {
            id: typeof wap.generateId === "function" ? wap.generateId() : "community-" + Date.now(),
            to: communityJid,
            type: "get",
            xmlns: "w:g2"
          }, [wap.wap("sub_groups", {})]);
          const response = await sendIq.deprecatedCastStanza(stanza);
          return { ok: true, value: parseCommunityLinkedGroups(response) };
        } catch (error) {
          return { ok: false, error: serializeError(error) };
        }

        function parseCommunityLinkedGroups(node: unknown): CommunityLinkedGroupPageResult[] {
          const subGroupsNode = findChild(node, "sub_groups");
          const groups = children(subGroupsNode, "group");
          return groups.flatMap((groupNode) => {
            const attrs = recordAttr(groupNode, "attrs");
            const chatId = groupJidFromAttr(attrs.id);
            if (!chatId) {
              return [];
            }
            const subject = typeof attrs.subject === "string" ? attrs.subject.trim() : "";
            const size = Number(attrs.size);
            return [{
              chatId,
              ...(subject ? { displayName: subject } : {}),
              ...(Number.isFinite(size) ? { participantCount: size } : {})
            }];
          });
        }

        function findChild(node: unknown, tag: string): unknown {
          if (!isRecord(node)) {
            return undefined;
          }
          if (node.tag === tag) {
            return node;
          }
          return children(node).find((child) => isRecord(child) && child.tag === tag);
        }

        function children(node: unknown, tag?: string): unknown[] {
          if (!isRecord(node) || !Array.isArray(node.content)) {
            return [];
          }
          return tag ? node.content.filter((child) => isRecord(child) && child.tag === tag) : node.content;
        }

        function recordAttr(node: unknown, key: string): Record<string, any> {
          const value = isRecord(node) ? node[key] : undefined;
          return isRecord(value) ? value : {};
        }

        function groupJidFromAttr(value: unknown): string | undefined {
          if (typeof value !== "string" || value.length === 0) {
            return undefined;
          }
          return value.endsWith("@g.us") ? value : value + "@g.us";
        }

        function isRecord(value: unknown): value is Record<string, any> {
          return Boolean(value && typeof value === "object" && !Array.isArray(value));
        }
      },
      parentCommunityJid
    );
    if (!result.ok) {
      throw new Error("WhatsApp community linked-group discovery failed: " + formatPageError(result.error));
    }
    return result.value.map((group) => ({
      chatId: group.chatId,
      displayName: group.displayName?.trim() || group.chatId,
      ...(group.participantCount !== undefined ? { participantCount: group.participantCount } : {})
    }));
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

  async createGroup(
    title: string,
    participantWids: string[],
    options: CreateGroupOptions = {}
  ): Promise<CreatedGroup> {
    const client = this.requireClient();
    if (typeof client.createGroup !== 'function') {
      throw new Error('Transport method not supported by current whatsapp-web.js Client: createGroup');
    }
    const result = await client.createGroup(title, participantWids, options);
    if (typeof result === 'string') {
      throw new Error('WhatsApp createGroup failed.');
    }

    const chatId = normalizeCreatedGroupChatId(result?.gid);
    if (!chatId) {
      throw new Error('WhatsApp createGroup did not return a group chat id.');
    }

    return {
      chatId,
      title: typeof result?.title === 'string' ? result.title : title,
      participants: normalizeCreateGroupParticipants(result?.participants)
    };
  }

  async createCommunity(title: string, options: CreateCommunityOptions = {}): Promise<CreatedCommunity> {
    const client = this.requireClient();
    const page = client.pupPage;
    if (!page?.evaluate) {
      throw new Error('Transport method not supported by current whatsapp-web.js Client: createCommunity');
    }

    const result = await page.evaluate<CommunityIqPageResult<CreatedCommunityPageResult>>(
      async (communityTitle: string, communityOptions: { description?: string | undefined }) => {
        const serializeError = (error: any): SerializedPageError => ({
          name: typeof error?.name === 'string' ? error.name : undefined,
          message: typeof error?.message === 'string' ? error.message : undefined,
          string: String(error),
          typeName: typeof error?.type?.name === 'string' ? error.type.name : undefined,
          typeText: typeof error?.type?.value?.text === 'string' ? error.type.value.text : undefined,
          typeCode: typeof error?.type?.value?.code === 'number' || typeof error?.type?.value?.code === 'string'
            ? error.type.value.code
            : undefined
        });

        try {
          const runtime = globalThis as Record<string, any>;
          const requireModule = runtime.require;
          if (typeof requireModule !== 'function') {
            throw new Error('WhatsApp runtime module loader is unavailable.');
          }

          const candidates = [
            { moduleName: 'WAWebCommunityCreateJob', methodNames: ['createCommunity', 'create'] },
            { moduleName: 'WAWebCommunityCreateUtils', methodNames: ['createCommunity', 'create'] },
            { moduleName: 'WAWebCommunityCreateStore', methodNames: ['createCommunity', 'create'] }
          ];
          let lastError: any;
          for (const candidate of candidates) {
            let moduleValue: any;
            try {
              moduleValue = requireModule(candidate.moduleName);
            } catch (error) {
              lastError = error;
              continue;
            }
            for (const methodName of candidate.methodNames) {
              const create = moduleValue?.[methodName];
              if (typeof create !== 'function') {
                continue;
              }
              try {
                const raw = await create.call(moduleValue, {
                  title: communityTitle,
                  subject: communityTitle,
                  name: communityTitle,
                  description: communityOptions.description ?? ''
                });
                const normalized = normalizeCreatedCommunity(raw, communityTitle, communityOptions.description);
                if (!normalized.chatId) {
                  throw new Error('WhatsApp private createCommunity returned no community chat id.');
                }
                return { ok: true, value: normalized };
              } catch (error) {
                lastError = error;
              }
            }
          }
          throw new Error(
            'WhatsApp Web community creation modules are unavailable or rejected the request.' +
            (lastError ? ' Last error: ' + String(lastError?.message ?? lastError) : '')
          );
        } catch (error) {
          return { ok: false, error: serializeError(error) };
        }

        function normalizeCreatedCommunity(raw: any, fallbackTitle: string, fallbackDescription: string | undefined): CreatedCommunityPageResult {
          const chatId = normalizeWid(
            raw?.wid ??
            raw?.communityWid ??
            raw?.communityJid ??
            raw?.jid ??
            raw?.id ??
            raw?.gid
          );
          const announcementGroupChatId = normalizeWid(
            raw?.announcementGroupWid ??
            raw?.announcementGroupJid ??
            raw?.defaultSubGroupWid ??
            raw?.defaultSubGroupJid ??
            raw?.default_sub_group
          );
          return {
            chatId,
            title: typeof raw?.title === 'string'
              ? raw.title
              : typeof raw?.subject === 'string'
                ? raw.subject
                : fallbackTitle,
            ...(typeof raw?.description === 'string'
              ? { description: raw.description }
              : fallbackDescription
                ? { description: fallbackDescription }
                : {}),
            ...(announcementGroupChatId ? { announcementGroupChatId } : {})
          };
        }

        function normalizeWid(value: any): string {
          if (typeof value === 'string') {
            return value.endsWith('@g.us') ? value : value.includes('@') ? value : `${value}@g.us`;
          }
          if (typeof value?._serialized === 'string') {
            return value._serialized;
          }
          if (typeof value?.user === 'string' && typeof value?.server === 'string') {
            return `${value.user}@${value.server}`;
          }
          if (typeof value?.id === 'string') {
            return value.id.endsWith('@g.us') ? value.id : `${value.id}@g.us`;
          }
          return '';
        }
      },
      title,
      options
    );
    if (!result.ok) {
      throw new Error('WhatsApp community creation failed: ' + formatPageError(result.error));
    }
    return {
      chatId: result.value.chatId,
      title: result.value.title?.trim() || title,
      ...(result.value.description ? { description: result.value.description } : {}),
      ...(result.value.announcementGroupChatId ? { announcementGroupChatId: result.value.announcementGroupChatId } : {})
    };
  }

  async getGroupMetadataSnapshot(chatId: string): Promise<GroupMetadataSnapshot> {
    const client = this.requireClient();
    const fromChat = await this.readGroupMetadataFromChat(chatId, client);
    if (fromChat) {
      return fromChat;
    }

    const fromChatModel = await this.readGroupMetadataFromChatModel(chatId, client);
    if (fromChatModel) {
      return fromChatModel;
    }

    const fromCollection = await this.readGroupMetadataFromCollection(chatId, client);
    if (fromCollection) {
      return fromCollection;
    }

    return {
      chatId,
      metadataKeys: [],
      source: 'not-found'
    };
  }

  async getChatMessages(chatId: string, options: ChatMessageFetchOptions = {}): Promise<NormalizedMessage[]> {
    const chat = await this.requireClient().getChatById(chatId);
    if (typeof chat?.fetchMessages !== 'function') {
      throw new Error('Transport method not supported by current whatsapp-web.js Chat: fetchMessages');
    }
    const fetchOptions: { limit?: number; fromMe?: boolean } = {};
    if (options.limit !== undefined) {
      fetchOptions.limit = Math.max(0, Math.floor(options.limit));
    }
    if (options.fromMe !== undefined) {
      fetchOptions.fromMe = options.fromMe;
    }
    const fetched = await chat.fetchMessages(fetchOptions);
    const messages = Array.isArray(fetched) ? fetched : [];
    const normalized = await Promise.all(messages.map(async (message) => {
      const normalized = await this.normalizeMessage(message);
      this.cacheMessage(normalized.id, message);
      return normalized;
    }));
    return normalized.sort((left, right) => left.timestamp.getTime() - right.timestamp.getTime());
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
      canPromoteDemote: botIsAdmin,
      canDeleteMessages: botIsAdmin,
      canApproveMembers: botIsAdmin,
      canManageInvite: botIsAdmin,
      canSetSubject: botIsAdmin,
      canSetDescription: botIsAdmin
    };
  }

  async addParticipant(chatId: string, participantWid: string): Promise<void> {
    await this.callGroupChatMethod(chatId, 'addParticipants', [[participantWid]]);
  }

  async removeParticipant(chatId: string, participantWid: string): Promise<void> {
    await this.callGroupChatMethod(chatId, 'removeParticipants', [[participantWid]]);
  }

  async promoteParticipant(chatId: string, participantWid: string): Promise<void> {
    await this.callGroupChatMethod(chatId, 'promoteParticipants', [[participantWid]]);
  }

  async demoteParticipant(chatId: string, participantWid: string): Promise<void> {
    await this.callGroupChatMethod(chatId, 'demoteParticipants', [[participantWid]]);
  }

  async approveMembershipRequest(chatId: string, participantWid: string): Promise<void> {
    await this.callGroupChatMethod(chatId, 'approveGroupMembershipRequests', [{ requesterIds: [participantWid] }]);
  }

  async rejectMembershipRequest(chatId: string, participantWid: string): Promise<void> {
    await this.callGroupChatMethod(chatId, 'rejectGroupMembershipRequests', [{ requesterIds: [participantWid] }]);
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

  async setGroupMembershipApprovalMode(chatId: string, enabled: boolean): Promise<void> {
    await this.setVerifiedGroupProperty(chatId, ['membership_approval_mode'], enabled, (raw) =>
      booleanLike(raw.membershipApprovalMode) === enabled
    );
  }

  async setGroupDisappearingMessages(chatId: string, durationSeconds: number): Promise<void> {
    await this.setVerifiedGroupProperty(chatId, ['ephemeral'], durationSeconds, (raw) =>
      Number(raw.ephemeralDuration) === durationSeconds
    );
  }

  async setGroupReportToAdminMode(chatId: string, enabled: boolean): Promise<void> {
    await this.setVerifiedGroupProperty(chatId, ['report_to_admin_mode'], enabled, (raw) =>
      booleanLike(raw.reportToAdminMode) === enabled
    );
  }

  async setCommunityGroupAddEveryoneAllowed(chatId: string, enabled: boolean): Promise<void> {
    await this.setVerifiedGroupProperty(chatId, ['allow_non_admin_sub_group_creation'], enabled, (raw) =>
      booleanLike(raw.allowNonAdminSubGroupCreation) === enabled
    );
  }

  async setGroupSubject(chatId: string, subject: string): Promise<void> {
    await this.callGroupChatMethod(chatId, 'setSubject', [subject]);
  }

  async setGroupDescription(chatId: string, description: string): Promise<void> {
    await this.callGroupChatMethod(chatId, 'setDescription', [description]);
  }

  async setGroupPicture(chatId: string, file: TransportFile): Promise<void> {
    const success = await this.callGroupChatMethod(chatId, 'setPicture', [
      await this.messageMediaFromTransportFile(file, 'setGroupPicture')
    ]);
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
    const page = this.requireClient().pupPage;
    if (!page?.evaluate) {
      return null;
    }
    const code = await page.evaluate<string | null>(async (groupId: string) => {
      const runtime = globalThis as Record<string, any>;
      const requireModule = runtime.require;
      if (typeof requireModule !== 'function') {
        throw new Error('WhatsApp runtime module loader is unavailable.');
      }
      const widFactory = requireModule('WAWebWidFactory');
      const inviteJob = requireModule('WAWebGroupInviteJob');
      if (typeof widFactory?.createWid !== 'function' || typeof inviteJob?.resetGroupInviteCode !== 'function') {
        throw new Error('WhatsApp group invite reset modules are unavailable.');
      }
      const codeResult = await inviteJob.resetGroupInviteCode(widFactory.createWid(groupId));
      const inviteCode = typeof codeResult === 'string' ? codeResult : codeResult?.code;
      return typeof inviteCode === 'string' && inviteCode.trim() ? inviteCode : null;
    }, chatId);
    return code;
  }

  async unlinkCommunityGroup(childGroupJid: string, parentCommunityJid: string): Promise<void> {
    assertGroupJid(childGroupJid, "childGroupJid");
    assertGroupJid(parentCommunityJid, "parentCommunityJid");
    const client = this.requireClient();
    const page = client.pupPage;
    if (!page?.evaluate) {
      throw new Error("Transport method not supported by current whatsapp-web.js Client: unlinkCommunityGroup");
    }

    const result = await page.evaluate<CommunityIqPageResult<null>>(
      async (groupJid: string, communityJid: string) => {
        const serializeError = (error: any): SerializedPageError => ({
          name: typeof error?.name === "string" ? error.name : undefined,
          message: typeof error?.message === "string" ? error.message : undefined,
          string: String(error),
          typeName: typeof error?.type?.name === "string" ? error.type.name : undefined,
          typeText: typeof error?.type?.value?.text === "string" ? error.type.value.text : undefined,
          typeCode: typeof error?.type?.value?.code === "number" || typeof error?.type?.value?.code === "string"
            ? error.type.value.code
            : undefined
        });

        try {
          const runtime = globalThis as Record<string, any>;
          const requireModule = runtime.require;
          if (typeof requireModule !== "function") {
            throw new Error("WhatsApp runtime module loader is unavailable.");
          }
          const wap = requireModule("WAWap");
          const sendIq = requireModule("WADeprecatedSendIq");
          if (typeof wap?.wap !== "function" || typeof sendIq?.deprecatedCastStanza !== "function") {
            throw new Error("WhatsApp community unlink modules are unavailable.");
          }
          const stanza = wap.wap("iq", {
            id: typeof wap.generateId === "function" ? wap.generateId() : "community-" + Date.now(),
            to: communityJid,
            type: "set",
            xmlns: "w:g2"
          }, [
            wap.wap("unlink", { unlink_type: "sub_group" }, [
              wap.wap("group", { jid: groupJid })
            ])
          ]);
          await sendIq.deprecatedCastStanza(stanza);
          return { ok: true, value: null };
        } catch (error) {
          return { ok: false, error: serializeError(error) };
        }
      },
      childGroupJid,
      parentCommunityJid
    );
    if (!result.ok) {
      throw new Error("WhatsApp community unlink failed: " + formatPageError(result.error));
    }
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

  private async callGroupChatMethod(chatId: string, method: string, args: unknown[]): Promise<unknown> {
    const chat = await this.requireClient().getChatById(chatId);
    const fn = chat?.[method];
    if (typeof fn !== 'function') {
      throw new Error(`Transport method not supported by current whatsapp-web.js GroupChat: ${method}`);
    }
    return fn.apply(chat, args);
  }

  private async messageMediaFromTransportFile(file: TransportFile, operation: string): Promise<unknown> {
    // eslint-disable-next-line @typescript-eslint/no-var-requires
    const wwebjs = require('whatsapp-web.js') as {
      MessageMedia: new (mimeType: string, data: string, filename?: string) => unknown;
    };
    const buffer = file.buffer ?? (file.path ? await readFile(file.path) : undefined);
    if (!buffer) {
      throw new Error(`${operation} requires either an in-memory buffer or a file path.`);
    }
    return new wwebjs.MessageMedia(file.mimeType, buffer.toString('base64'), file.filename);
  }

  private async setVerifiedGroupProperty(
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
            return;
          }
        }
        failures.push(`${propertyName}: metadata did not change`);
      } catch (error) {
        failures.push(`${propertyName}: ${error instanceof Error ? error.message : String(error)}`);
      }
    }
    throw new Error(`WhatsApp group property update failed for ${chatId}: ${failures.join('; ')}`);
  }

  private async setGroupPropertyViaPrivateApi(chatId: string, propertyName: string, propertyValue: string | number | boolean): Promise<boolean> {
    const page = this.requireClient().pupPage;
    if (!page?.evaluate) {
      throw new Error('Transport method not supported by current whatsapp-web.js Client: setGroupProperty');
    }
    return page.evaluate<boolean>(
      async (groupId: string, name: string, value: string | number | boolean) => {
        const chat = await (globalThis as any).WWebJS.getChat(groupId, { getAsModel: false });
        try {
          await (globalThis as any)
            .require('WAWebSetPropertyGroupAction')
            .setGroupProperty(chat, name, value);
          return true;
        } catch (err: any) {
          if (err?.name === 'ServerStatusCodeError') {
            return false;
          }
          throw err;
        }
      },
      chatId,
      propertyName,
      propertyValue
    );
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

  private async readGroupMetadataFromChat(
    chatId: string,
    client: WhatsappClientLike
  ): Promise<GroupMetadataSnapshot | undefined> {
    try {
      const chat = await client.getChatById(chatId);
      return snapshotFromGroupMetadata(chatId, chat?.groupMetadata, 'chat.groupMetadata');
    } catch (error) {
      logger.debug({ error, chatId }, 'Unable to read WhatsApp group metadata from chat');
      return undefined;
    }
  }

  private async readGroupMetadataFromChatModel(
    chatId: string,
    client: WhatsappClientLike
  ): Promise<GroupMetadataSnapshot | undefined> {
    const page = client.pupPage;
    if (!page?.evaluate) {
      return undefined;
    }

    try {
      const model = await page.evaluate(async (targetChatId: string) => {
        const runtime = globalThis as Record<string, any>;
        const requireModule = runtime.require;
        const wwebjs = runtime.WWebJS;
        if (typeof requireModule !== 'function' || typeof wwebjs?.getChatModel !== 'function') {
          return null;
        }

        const collections = requireModule('WAWebCollections');
        const widFactory = requireModule('WAWebWidFactory');
        const chatWid = typeof widFactory?.createWid === 'function'
          ? widFactory.createWid(targetChatId)
          : targetChatId;
        let chat = collections?.Chat?.get?.(chatWid) ?? collections?.Chat?.get?.(targetChatId);
        if (!chat) {
          const findResult = await requireModule('WAWebFindChatAction')?.findOrCreateLatestChat?.(chatWid);
          chat = findResult?.chat;
        }
        return chat ? wwebjs.getChatModel(chat) : null;
      }, chatId);

      if (!isRecord(model)) {
        return undefined;
      }
      return snapshotFromGroupMetadata(chatId, model.groupMetadata, 'pupPage.WWebJS.getChatModel');
    } catch (error) {
      logger.debug({ error, chatId }, 'Unable to read WhatsApp group metadata from WWebJS chat model');
      return undefined;
    }
  }

  private async readGroupMetadataFromCollection(
    chatId: string,
    client: WhatsappClientLike
  ): Promise<GroupMetadataSnapshot | undefined> {
    const page = client.pupPage;
    if (!page?.evaluate) {
      return undefined;
    }

    try {
      const metadata = await page.evaluate(async (targetChatId: string) => {
        const runtime = globalThis as Record<string, any>;
        const requireModule = runtime.require;
        if (typeof requireModule !== 'function') {
          return null;
        }

        const collections = requireModule('WAWebCollections');
        const widFactory = requireModule('WAWebWidFactory');
        const chatWid = typeof widFactory?.createWid === 'function'
          ? widFactory.createWid(targetChatId)
          : targetChatId;
        const collection = collections?.GroupMetadata ?? collections?.WAWebGroupMetadataCollection;
        if (!collection) {
          return null;
        }

        if (typeof collection.update === 'function') {
          await collection.update(chatWid);
        }

        const model = collection.get?.(chatWid) ?? collection.get?.(targetChatId);
        if (!model) {
          return null;
        }

        return typeof model.serialize === 'function' ? model.serialize() : model;
      }, chatId);

      return snapshotFromGroupMetadata(chatId, metadata, 'pupPage.groupMetadataCollection');
    } catch (error) {
      logger.debug({ error, chatId }, 'Unable to read WhatsApp group metadata from group metadata collection');
      return undefined;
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
  const linkedParent = normalizeSerializedWid(metadata.linkedParent) ?? normalizeSerializedWid(metadata.parentGroup);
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
  const affectedWids = unique([
    ...stringArray(record.recipientIds),
    ...stringArray(record.participants),
    firstString([record.recipientId, record.participant, record.author, nestedValue(record, ['id', 'participant'])])
  ]);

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
    ...(firstString([record.actor, record.author, record.by]) ? { actorWid: firstString([record.actor, record.author, record.by]) } : {}),
    raw: payload
  };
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

function pairingCodeCooldownMs(value: number | undefined): number {
  const requested = Number(value ?? 180000);
  return Math.max(Number.isFinite(requested) ? Math.floor(requested) : 180000, 180000);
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

function errorMessage(error: unknown): string {
  if (error instanceof Error) {
    return error.message;
  }
  return String(error);
}

function assertGroupJid(value: string, fieldName: string): void {
  if (!value.endsWith('@g.us')) {
    throw new Error(`${fieldName} must be a WhatsApp group JID ending in @g.us.`);
  }
}

function formatPageError(error: SerializedPageError, rejectedMessage = 'WhatsApp rejected page request'): string {
  if (error.typeText || error.typeCode) {
    const type = error.typeText && error.typeCode
      ? `${error.typeText} (${String(error.typeCode)})`
      : String(error.typeText ?? error.typeCode);
    const waitHint = String(error.typeCode) === '429' ? ' Wait before trying again.' : '';
    return rejectedMessage + ": " + type + "." + waitHint;
  }
  const message = [error.name, error.message].filter(Boolean).join(': ');
  if (message) {
    return message;
  }
  return error.string || 'Unknown WhatsApp page request error.';
}
