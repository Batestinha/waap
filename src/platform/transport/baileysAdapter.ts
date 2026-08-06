import { createHash } from 'node:crypto';
import { mkdir, readFile, rm } from 'node:fs/promises';
import { isAbsolute, join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import pino from 'pino';
import type {
  AnyMessageContent,
  BaileysEventMap,
  ConnectionState,
  GroupMetadata,
  WASocket,
  WAMessage,
  WAMessageKey,
  WAVersion,
  proto
} from '@whiskeysockets/baileys';
import type { AppConfig } from '../config/runtimeConfig';
import { logger } from '../logging/logger';
import { normalizePairingPhoneNumber } from './clientFactory';
import { extractMessageLinks, inferChatContext } from './whatsappWebNormalizer';
import { serializeWhatsAppMessageKey } from './messageIds';
import { acceptedPairingCode } from './pairingCode';
import { downloadProfilePictureUrl } from './profilePicture';
import { qrCodeMatrix } from './qrCodeMatrix';
import { preparePollContent } from './pollContract';
import { splitTransportText } from './textChunking';
import { whatsappOutboundMimeType } from './mediaMimeType';
import { TransportProviderUnavailableError } from './transportErrors';
import {
  loadTransportFileBuffer,
  OUTBOUND_DOCUMENT_MAX_BYTES
} from './transportFileLoader';
import type {
  AddParticipantsWithHistoryOptions,
  AddParticipantsWithHistoryResult,
  AddParticipantResult,
  ChatMessageFetchOptions,
  ChatHistoryPreparationOptions,
  ChatHistoryPreparationResult,
  CommunityGroupSuggestion,
  CommunityGroupSuggestionRejectionResult,
  CommunityLinkedGroup,
  CreateCommunityOptions,
  CreatedCommunity,
  CreatedGroup,
  DownloadedMedia,
  GroupCapabilities,
  GroupMetadataSnapshot,
  GroupParticipant,
  KnownContact,
  KnownGroup,
  NormalizedMessage,
  NormalizedParticipantChangeEvent,
  OutboundSendResult,
  PollVoteEvent,
  PollVoteReadback,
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
  TransportStatusSnapshot
} from './transportTypes';
import { quotedMessageIdFromQuotePolicy } from './transportTypes';
import {
  listBaileysCommunityGroupSuggestions,
  rejectBaileysCommunityGroupSuggestion
} from './baileysCommunitySuggestions';

type BaileysModule = typeof import('@whiskeysockets/baileys');
type BaileysSocketConfig = Parameters<BaileysModule['makeWASocket']>[0];
type BaileysPasskeyAssertionSigner = NonNullable<BaileysSocketConfig['signPasskeyAssertion']>;
type BaileysPairingUpdate = BaileysEventMap['pairing.update'];

interface BaileysAdapterOptions {
  authPath?: string | undefined;
  importBaileys?: (() => Promise<BaileysModule>) | undefined;
  signPasskeyAssertion?: BaileysPasskeyAssertionSigner | undefined;
}

const nativeImport = new Function('specifier', 'return import(specifier)') as <T>(specifier: string) => Promise<T>;
const pollOptionNumberPattern = /^\s*(\d+)[).:-]\s+/;
const BAILEYS_PAIRING_QR_WAIT_TIMEOUT_MS = 30_000;
const BAILEYS_PAIRING_QUERY_TIMEOUT_MS = 30_000;
const BAILEYS_READY_WAIT_TIMEOUT_MS = 20_000;
const BAILEYS_VERSION_FETCH_TIMEOUT_MS = 5_000;
const BAILEYS_RESTART_REQUIRED_RECONNECT_LIMIT = 2;
const BAILEYS_BROWSER_NAME = 'Chrome';

let loadedBaileys: Promise<BaileysModule> | undefined;
const loadedPasskeySigners = new Map<string, Promise<BaileysPasskeyAssertionSigner>>();

interface PairingQrWaiter {
  resolve(): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

interface ReadySocketWaiter {
  socket: WASocket;
  resolve(): void;
  reject(error: Error): void;
  timer: ReturnType<typeof setTimeout>;
}

export class BaileysAdapter implements TransportAdapter {
  private readonly authPath: string;
  private readonly importBaileys: () => Promise<BaileysModule>;
  private readonly configuredPasskeySigner: BaileysPasskeyAssertionSigner | undefined;
  private socket: WASocket | undefined;
  private saveCreds: (() => Promise<void>) | undefined;
  private handlers: TransportEventHandlers = {};
  private ready = false;
  private connected = false;
  private currentWid: string | undefined;
  private lastStatusMessage: string | undefined;
  private passkeyPairingMessage: string | undefined;
  private restartRequiredReconnects = 0;
  private restartRequiredReconnecting = false;
  private pairingQrReady = false;
  private readonly pairingQrWaiters = new Set<PairingQrWaiter>();
  private readonly readySocketWaiters = new Set<ReadySocketWaiter>();
  private readonly contacts = new Map<string, KnownContact>();
  private readonly groups = new Map<string, GroupMetadata>();
  private readonly messages = new Map<string, WAMessage>();
  private readonly chatMessages = new Map<string, WAMessage[]>();

  constructor(
    private readonly config: AppConfig,
    options: BaileysAdapterOptions = {}
  ) {
    this.authPath = options.authPath ?? config.WA_BAILEYS_AUTH_PATH ?? '';
    this.importBaileys = options.importBaileys ?? loadBaileys;
    this.configuredPasskeySigner = options.signPasskeyAssertion;
  }

  async start(handlers: TransportEventHandlers): Promise<void> {
    this.handlers = handlers;
    if (!this.authPath) {
      throw new TransportProviderUnavailableError('baileys', 'WA_BAILEYS_AUTH_PATH is not configured.');
    }
    await mkdir(this.authPath, { recursive: true });
    this.pairingQrReady = false;
    const baileys = await this.importBaileys();
    const { state, saveCreds } = await baileys.useMultiFileAuthState(this.authPath);
    this.saveCreds = saveCreds;
    const webVersion = await latestBaileysWebVersion(baileys);
    const browser = baileys.Browsers.ubuntu(BAILEYS_BROWSER_NAME);
    const signPasskeyAssertion = this.configuredPasskeySigner
      ?? await loadConfiguredBaileysPasskeySigner(this.config.WA_BAILEYS_PASSKEY_SIGNER_MODULE);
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
    this.socket = socket;
    socket.ev.on('creds.update', () => {
      void saveCreds().catch((error) => logger.warn({ error }, 'Unable to persist Baileys credentials'));
    });
    socket.ev.on('connection.update', (update) => {
      void this.handleConnectionUpdate(socket, update).catch((error) => logger.warn({ error }, 'Baileys connection update failed'));
    });
    socket.ev.on('pairing.update', (update) => {
      void this.handlePairingUpdate(update).catch((error) => logger.warn({ error }, 'Baileys pairing update failed'));
    });
    socket.ev.on('messages.upsert', (event) => {
      void this.handleMessagesUpsert(event).catch((error) => logger.warn({ error }, 'Baileys message event handling failed'));
    });
    socket.ev.on('messages.update', (updates) => {
      void this.handleMessageUpdates(updates).catch((error) => logger.warn({ error }, 'Baileys message update handling failed'));
    });
    socket.ev.on('messaging-history.set', (event) => {
      this.rememberContacts(event.contacts);
      this.rememberMessages(event.messages);
    });
    socket.ev.on('contacts.upsert', (contacts) => this.rememberContacts(contacts));
    socket.ev.on('contacts.update', (contacts) => this.rememberContacts(contacts));
    socket.ev.on('groups.upsert', (groups) => this.rememberGroups(groups));
    socket.ev.on('groups.update', (groups) => this.rememberGroups(groups));
    socket.ev.on('group-participants.update', (event) => {
      void this.handlers.onParticipantChange?.(normalizeParticipantChange(event));
    });
  }

  async stop(): Promise<void> {
    const socket = this.socket;
    this.socket = undefined;
    this.ready = false;
    this.connected = false;
    this.pairingQrReady = false;
    this.passkeyPairingMessage = undefined;
    this.rejectPairingQrWaiters(new Error('Baileys connection closed before a login QR was received.'));
    this.rejectReadySocketWaiters(new Error('Baileys connection closed before it became ready.'), socket);
    if (socket) {
      await socket.end(undefined);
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
          state: this.ready ? 'ready' : this.socket ? 'starting' : 'disconnected',
          ...(this.currentWid ? { userWid: this.currentWid } : {}),
          ...(message ? { message } : {})
        }
      ]
    };
  }

  async requestPairingCode(phoneNumber?: string, showNotification?: boolean): Promise<TransportPairingCode> {
    const normalizedPhoneNumber = normalizePairingPhoneNumber(phoneNumber || this.config.WA_PAIRING_PHONE_NUMBER);
    if (!normalizedPhoneNumber) {
      throw new Error('A pairing phone number is required before requesting a Baileys pairing code.');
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
    await this.resetAuthForPairing(true);
  }

  async unpair(): Promise<void> {
    const socket = this.requireSocket();
    await socket.logout('operator requested Baileys unlink');
    this.ready = false;
    this.currentWid = undefined;
  }

  async sendText(chatId: string, text: string, options?: SendTextOptions): Promise<OutboundSendResult> {
    let result: OutboundSendResult = {};
    for (const chunk of splitTransportText(text)) {
      result = await this.sendMessage(chatId, {
        text: chunk,
        ...(options?.mentionedWids?.length ? { mentions: options.mentionedWids.map(requireBaileysJid) } : {})
      }, options);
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

  async getPollVotes(pollWaMsgId: string): Promise<PollVoteReadback> {
    return {
      pollWaMsgId,
      coverage: 'incomplete',
      source: 'baileys',
      votes: [],
      reason: 'public_poll_readback_unsupported'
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

  async deleteMessage(messageId: string): Promise<void> {
    const key = messageKeyFromSerializedId(messageId);
    await this.sendMessage(key.remoteJid ?? '', { delete: key });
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

  async listCommunityGroupSuggestions(
    communityJid: string,
    joinedSubgroupHintJid: string
  ): Promise<CommunityGroupSuggestion[]> {
    const socket = await this.requireReadySocket();
    return listBaileysCommunityGroupSuggestions(socket, communityJid, joinedSubgroupHintJid);
  }

  async rejectCommunityGroupSuggestion(
    suggestion: CommunityGroupSuggestion,
    joinedSubgroupHintJid: string
  ): Promise<CommunityGroupSuggestionRejectionResult> {
    const socket = await this.requireReadySocket();
    return rejectBaileysCommunityGroupSuggestion(socket, suggestion, joinedSubgroupHintJid);
  }

  async getKnownContacts(): Promise<KnownContact[]> {
    return [...this.contacts.values()];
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

  async saveContactToAddressBook(_wid: string, _displayName: string): Promise<void> {
    return this.unsupported('saveContactToAddressBook');
  }

  async createGroup(title: string, participantWids: string[]): Promise<CreatedGroup> {
    const socket = await this.requireReadySocket();
    const created = await socket.groupCreate(title, participantWids.map(requireBaileysJid));
    this.rememberGroups([created]);
    return {
      chatId: platformWid(created.id),
      title: created.subject || title,
      participants: Object.fromEntries(participantWids.map((wid) => [wid, {
        isGroupCreator: false,
        isInviteV4Sent: false
      }]))
    };
  }

  async createCommunity(title: string, options?: CreateCommunityOptions): Promise<CreatedCommunity> {
    const socket = await this.requireReadySocket();
    const created = await socket.communityCreate(title, options?.description ?? '');
    if (!created) {
      throw new Error('Baileys did not return created community metadata.');
    }
    this.rememberGroups([created]);
    return {
      chatId: platformWid(created.id),
      title: created.subject || title,
      ...(created.desc ? { description: created.desc } : {})
    };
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
    const metadata = await this.groupMetadata(chatId);
    const socketUser = this.socket?.user as { id?: string | null; lid?: string | null } | undefined;
    const botAliases = new Set(
      [this.currentWid, socketUser?.id, socketUser?.lid]
        .filter(Boolean)
        .map((jid) => platformWid(jid ?? ''))
    );
    const bot = metadata.participants.find((participant) => botAliases.has(platformWid(participant.id)));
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

  async canSendGroupHistoryBundle(_chatId: string): Promise<boolean> {
    return false;
  }

  addParticipantsWithHistory(_chatId: string, _participantWids: string[], _options: AddParticipantsWithHistoryOptions): Promise<AddParticipantsWithHistoryResult> {
    return this.unsupported('addParticipantsWithHistory');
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

  async setGroupMembershipApprovalMode(chatId: string, enabled: boolean): Promise<void> {
    const socket = await this.requireReadySocket();
    await socket.groupJoinApprovalMode(requireBaileysJid(chatId), enabled ? 'on' : 'off');
  }

  async setGroupDisappearingMessages(chatId: string, durationSeconds: number): Promise<void> {
    const socket = await this.requireReadySocket();
    await socket.groupToggleEphemeral(requireBaileysJid(chatId), durationSeconds);
  }

  setGroupReportToAdminMode(_chatId: string, _enabled: boolean): Promise<void> {
    return this.unsupported('setGroupReportToAdminMode');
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

  async linkCommunityGroup(childGroupJid: string, parentCommunityJid: string): Promise<void> {
    const socket = await this.requireReadySocket();
    await socket.communityLinkGroup(requireBaileysJid(childGroupJid), requireBaileysJid(parentCommunityJid));
  }

  async unlinkCommunityGroup(childGroupJid: string, parentCommunityJid: string): Promise<void> {
    const socket = await this.requireReadySocket();
    await socket.communityUnlinkGroup(requireBaileysJid(childGroupJid), requireBaileysJid(parentCommunityJid));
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
    const quoted = quotedMessageForOptions(options, this.messages);
    const sent = await socket.sendMessage(requireBaileysJid(chatId), content, quoted ? { quoted } : undefined);
    if (sent) {
      this.rememberMessages([sent]);
      return outboundResultFromMessage(sent);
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
    if (registration === 'missing' || (registration === 'registered' && !clearRegisteredAuth)) {
      return;
    }
    await rm(this.authPath, { recursive: true, force: true });
    await mkdir(this.authPath, { recursive: true });
  }

  private async requireReadySocket(): Promise<WASocket> {
    const socket = this.requireSocket();
    if (!this.ready && socket.authState.creds.registered === true) {
      await this.waitForReadySocket(socket);
    }
    if (!this.ready || this.socket !== socket) {
      throw new TransportProviderUnavailableError('baileys', this.lastStatusMessage ?? 'Baileys feature provider is not linked yet.');
    }
    return socket;
  }

  private async handleConnectionUpdate(socket: WASocket, update: Partial<ConnectionState>): Promise<void> {
    if (socket !== this.socket) {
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
      this.connected = true;
      this.ready = true;
      this.passkeyPairingMessage = undefined;
      this.restartRequiredReconnects = 0;
      this.restartRequiredReconnecting = false;
      this.currentWid = platformWid(socket.user?.id ?? this.currentWid ?? '');
      this.lastStatusMessage = undefined;
      this.resolveReadySocketWaiters(socket);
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
      this.lastStatusMessage = 'Baileys is connecting.';
    } else if (update.connection === 'close') {
      this.connected = false;
      this.ready = false;
      this.lastStatusMessage = update.lastDisconnect?.error?.message ?? 'Baileys connection closed.';
      this.rejectReadySocketWaiters(
        new Error(`Baileys connection closed before it became ready: ${this.lastStatusMessage}`),
        socket
      );
      this.rejectPairingQrWaiters(new Error(`Baileys connection closed before a login QR was received: ${this.lastStatusMessage}`));
      if (this.shouldReconnectAfterRestartRequired(update.lastDisconnect?.error)) {
        const message = 'Baileys requested a post-pairing socket restart.';
        this.lastStatusMessage = message;
        await this.handlers.onDisconnected?.(message);
        if (this.socket === socket) {
          this.restartAfterRequiredDisconnect();
        }
        return;
      }
      await this.handlers.onDisconnected?.(this.lastStatusMessage);
    }
  }

  private async handlePairingUpdate(update: BaileysPairingUpdate): Promise<void> {
    const message = baileysPairingUpdateMessage(update);
    this.passkeyPairingMessage = message;
    if (update.state === 'failed') {
      await this.handlers.onPairingCodeError?.(message);
    }
  }

  private shouldReconnectAfterRestartRequired(error: unknown): boolean {
    if (this.restartRequiredReconnecting || this.restartRequiredReconnects >= BAILEYS_RESTART_REQUIRED_RECONNECT_LIMIT) {
      return false;
    }
    if (!isBaileysRestartRequiredDisconnect(error)) {
      return false;
    }
    return this.socket?.authState.creds.registered === true;
  }

  private restartAfterRequiredDisconnect(): void {
    this.restartRequiredReconnecting = true;
    this.restartRequiredReconnects += 1;
    void this.restartSocketForPairing({ clearRegisteredAuth: false })
      .catch((error) => {
        this.lastStatusMessage = `Baileys post-pairing restart failed: ${errorMessage(error)}`;
        logger.warn({ error }, 'Unable to restart Baileys after restart-required disconnect');
      })
      .finally(() => {
        this.restartRequiredReconnecting = false;
      });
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

  private waitForReadySocket(socket: WASocket): Promise<void> {
    if (this.ready && this.socket === socket) {
      return Promise.resolve();
    }
    return new Promise((resolve, reject) => {
      const waiter: ReadySocketWaiter = {
        socket,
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

  private resolveReadySocketWaiters(socket: WASocket | undefined): void {
    if (!socket) {
      return;
    }
    for (const waiter of [...this.readySocketWaiters]) {
      if (waiter.socket === socket) {
        waiter.resolve();
      }
    }
  }

  private rejectReadySocketWaiters(error: Error, socket: WASocket | undefined): void {
    for (const waiter of [...this.readySocketWaiters]) {
      if (!socket || waiter.socket === socket) {
        waiter.reject(error);
      }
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

  private async updateParticipants(
    chatId: string,
    participantWids: string[],
    action: 'add' | 'remove' | 'promote' | 'demote'
  ): Promise<Array<{ status?: string | undefined }>> {
    const socket = await this.requireReadySocket();
    return socket.groupParticipantsUpdate(requireBaileysJid(chatId), participantWids.map(requireBaileysJid), action);
  }

  private async requestParticipantsUpdate(chatId: string, participantWids: string[], action: 'approve' | 'reject'): Promise<void> {
    const socket = await this.requireReadySocket();
    await socket.groupRequestParticipantsUpdate(requireBaileysJid(chatId), participantWids.map(requireBaileysJid), action);
  }

  private unsupported(method: string): Promise<never> {
    return Promise.reject(new Error(`Baileys transport does not support ${method} yet.`));
  }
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

function isBaileysRestartRequiredDisconnect(error: unknown): boolean {
  if (!error) {
    return false;
  }
  const statusCode = isRecord(error) && isRecord(error.output) && typeof error.output.statusCode === 'number'
    ? error.output.statusCode
    : isRecord(error) && typeof error.statusCode === 'number'
      ? error.statusCode
      : undefined;
  if (statusCode === 515) {
    return true;
  }
  const message = error instanceof Error
    ? error.message
    : isRecord(error) && typeof error.message === 'string'
      ? error.message
      : String(error);
  return /stream errored/i.test(message) && /restart required/i.test(message);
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
