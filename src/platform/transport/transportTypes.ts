import { splitTransportText } from './textChunking';
import { serializeWhatsAppMessageKey } from './messageIds';

export type ChatContext = 'private' | 'group';
export type OutboundAddressMode = 'pn' | 'lid' | 'direct';

export interface OutboundSendAttempt {
  addressMode: OutboundAddressMode;
  chatId: string;
  messageId?: string | undefined;
  remoteChatId?: string | undefined;
  ack?: number | undefined;
  error?: string | undefined;
}

export interface PrivateDeliveryFallback {
  chatId: string;
  mentionedWids: string[];
  quotePolicy?: QuotePolicy | undefined;
  quotedMessageId?: string | undefined;
}

export interface PrivateDeliveryFallbackResult extends PrivateDeliveryFallback {
  reason: string;
}

export interface OutboundSendResult {
  messageId?: string;
  remoteChatId?: string;
  ack?: number;
  addressMode?: OutboundAddressMode | undefined;
  deliveryChatId?: string | undefined;
  attempts?: OutboundSendAttempt[] | undefined;
  privateDeliveryFallback?: PrivateDeliveryFallbackResult | undefined;
}

export interface SendTextOptions {
  quotePolicy?: QuotePolicy | undefined;
  quotedMessageId?: string | undefined;
  mentionedWids?: string[] | undefined;
  requiredRemoteChatId?: string | undefined;
  waitForServerAck?: boolean | undefined;
  deliveryAckTimeoutMs?: number | undefined;
  privateDeliveryFallback?: PrivateDeliveryFallback | undefined;
}

export interface SendMediaOptions extends SendTextOptions {
  caption?: string | undefined;
  waitUntilMsgSent?: boolean | undefined;
}

export interface SendDocumentOptions extends SendTextOptions {
  caption?: string | undefined;
}

export type QuotePolicy =
  | {
      mode: 'required';
      messageId: string;
      sourceChatId?: string | undefined;
      reason?: string | undefined;
    }
  | {
      mode: 'optional';
      messageId: string;
      sourceChatId?: string | undefined;
      reason?: string | undefined;
    }
  | {
      mode: 'none';
      reason: string;
    };

export function requiredQuotePolicy(
  messageId: string,
  sourceChatId?: string | undefined,
  reason?: string | undefined
): QuotePolicy {
  return {
    mode: 'required',
    messageId,
    ...(sourceChatId ? { sourceChatId } : {}),
    ...(reason ? { reason } : {})
  };
}

export function optionalQuotePolicy(
  messageId: string,
  sourceChatId?: string | undefined,
  reason?: string | undefined
): QuotePolicy {
  return {
    mode: 'optional',
    messageId,
    ...(sourceChatId ? { sourceChatId } : {}),
    ...(reason ? { reason } : {})
  };
}

export function quotedMessageIdFromQuotePolicy(policy?: QuotePolicy | undefined): string | undefined {
  return policy && policy.mode !== 'none' ? policy.messageId : undefined;
}

export function quotePolicyFromQuotedMessageId(
  quotedMessageId?: string | undefined,
  mode: 'optional' | 'required' = 'optional',
  sourceChatId?: string | undefined,
  reason?: string | undefined
): QuotePolicy | undefined {
  if (!quotedMessageId) {
    return undefined;
  }
  return mode === 'required'
    ? requiredQuotePolicy(quotedMessageId, sourceChatId, reason)
    : optionalQuotePolicy(quotedMessageId, sourceChatId, reason);
}

export interface ChatMessageFetchOptions {
  limit?: number | undefined;
  fromMe?: boolean | undefined;
}

export interface QuotedMessageChainOptions {
  maxDepth?: number | undefined;
  fetchLimit?: number | undefined;
  syncIfMissing?: boolean | undefined;
}

export interface ChatHistorySyncResult {
  requested: boolean;
  started: boolean;
  error?: string | undefined;
}

export interface ChatHistoryBundleInspectResult {
  chatId: string;
  scanned: number;
  validBundleMessages: number;
  invalidBundleMessages: number;
  importedHistoryMessages: number;
}

export interface ChatHistoryBundleProcessResult extends ChatHistoryBundleInspectResult {
  processedBundleMessages: number;
  failedBundleMessages: number;
  errors: string[];
}

export interface ChatHistoryPreparationOptions {
  syncHistory?: boolean | undefined;
  syncWaitMs?: number | undefined;
  syncMessageCount?: number | undefined;
  oldestMessage?: ChatHistorySyncSeedMessage | undefined;
}

export interface ChatHistoryPreparationResult {
  chatId: string;
  historySync?: ChatHistorySyncResult | undefined;
  historyBundles?: ChatHistoryBundleProcessResult | undefined;
}

export interface ChatHistorySyncSeedMessage {
  chatId: string;
  messageId: string;
  fromMe: boolean;
  timestamp: Date;
  senderWid?: string | undefined;
}

export interface SendPollConfig {
  allowMultipleAnswers?: boolean;
  messageSecret?: Uint8Array;
}

export interface PollCharacterLimits {
  titleMaxCharacters?: number | undefined;
  optionMaxCharacters?: number | undefined;
}

export interface PollContentValidation {
  titleFits: boolean;
  optionsFit: boolean;
  limits?: PollCharacterLimits | undefined;
}

export type TransportPrivateProbeRisk = 'read-only' | 'mutation' | 'dangerous-mutation';

export type TransportPrivateProbeStatusKind = 'available' | 'degraded' | 'unsupported' | 'failed';

export interface TransportPrivateProbeStatus {
  id: string;
  risk: TransportPrivateProbeRisk;
  modules: string[];
  fallback: string;
  status: TransportPrivateProbeStatusKind;
  lastCheckedAt: string;
  detail?: string | undefined;
  lastError?: string | undefined;
  lastVerificationAt?: string | undefined;
}

export interface TransportPrivateProbeHealthReport {
  generatedAt: string;
  sessionReadyState: string;
  whatsappWebJsVersion?: string | undefined;
  whatsappWebBuild?: string | undefined;
  probes: TransportPrivateProbeStatus[];
}

export type TransportRuntimeMode = 'mock' | 'hybrid';
export type TransportProviderRuntimeId = string;
export type TransportProviderRole = 'primary' | 'fallback' | 'feature' | 'mock';
export type TransportProviderState = 'ready' | 'starting' | 'idle' | 'unavailable' | 'disconnected' | 'mock';
export type TransportMessageDecodeStatus = 'decoded' | 'undecoded-placeholder';

export interface TransportProviderStatus {
  providerId: TransportProviderRuntimeId;
  role: TransportProviderRole;
  ready: boolean;
  connected: boolean;
  state: TransportProviderState;
  capabilities?: string[] | undefined;
  features?: string[] | undefined;
  effectiveFeatures?: string[] | undefined;
  coveredByHigherPriorityFeatures?: string[] | undefined;
  userWid?: string | undefined;
  message?: string | undefined;
}

export interface TransportStatusSnapshot {
  mode: TransportRuntimeMode;
  activeProviderId?: TransportProviderRuntimeId | undefined;
  fallbackActive: boolean;
  fallbackReason?: string | undefined;
  components: TransportProviderStatus[];
}

export interface TransportFile {
  filename: string;
  mimeType: string;
  buffer?: Buffer;
  path?: string;
}

export interface DownloadedMedia {
  filename?: string;
  mimeType: string;
  buffer: Buffer;
}

export interface KnownGroup {
  chatId: string;
  displayName: string;
}

export interface CommunityLinkedGroup extends KnownGroup {
  participantCount?: number | undefined;
  isCommunityAnnounce?: boolean | undefined;
  isDefaultSubgroup?: boolean | undefined;
  isGeneralSubgroup?: boolean | undefined;
}

export interface CreatedGroupParticipantResult {
  statusCode?: number | undefined;
  message?: string | undefined;
  isGroupCreator: boolean;
  isInviteV4Sent: boolean;
}

export interface CreatedGroup {
  chatId: string;
  title: string;
  participants: Record<string, CreatedGroupParticipantResult>;
}

export type GroupHistoryMessageCount = 25 | 50 | 100;

export interface AddParticipantsWithHistoryOptions {
  selectedMessageCount: GroupHistoryMessageCount;
  autoSendInviteV4?: boolean | undefined;
  comment?: string | undefined;
}

export interface AddParticipantWithHistoryResult {
  participantWid: string;
  code?: number | undefined;
  message?: string | undefined;
  isInviteV4Sent: boolean;
  historyRequested: boolean;
}

export interface AddParticipantsWithHistoryResult {
  chatId: string;
  participants: AddParticipantWithHistoryResult[];
  history?: {
    selectedMessageCount: GroupHistoryMessageCount;
    requestedParticipantWids: string[];
    historyReceiverCount: number;
    nonHistoryReceiverCount: number;
  } | undefined;
}

export interface CreatedCommunity {
  chatId: string;
  title: string;
  description?: string | undefined;
  announcementGroupChatId?: string | undefined;
}

export interface CreateGroupOptions {
  parentGroupId?: string | undefined;
  messageTimer?: number | undefined;
  autoSendInviteV4?: boolean | undefined;
  comment?: string | undefined;
  memberAddMode?: boolean | undefined;
  membershipApprovalMode?: boolean | undefined;
  isRestrict?: boolean | undefined;
  isAnnounce?: boolean | undefined;
}

export interface CreateCommunityOptions {
  description?: string | undefined;
}

export interface CommunityLinkOptions {
  providerId?: string | undefined;
}

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface NormalizedMessageMediaMetadata {
  filename?: string | undefined;
  mimeType?: string | undefined;
  sizeBytes?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  durationSeconds?: number | undefined;
}

export interface GroupMetadataSnapshot {
  chatId: string;
  displayName?: string | undefined;
  linkedParent?: string | undefined;
  isCommunity?: boolean | undefined;
  isCommunityAnnounce?: boolean | undefined;
  metadataKeys: string[];
  source: 'chat.groupMetadata' | 'pupPage.WWebJS.getChatModel' | 'pupPage.groupMetadataCollection' | 'whatsmeow.GetGroupInfo' | 'baileys.groupMetadata' | 'not-found';
  raw?: JsonValue | undefined;
}

export interface KnownContact {
  wid: string;
  displayName?: string | undefined;
}

export interface KnownChat {
  chatId: string;
  displayName?: string | undefined;
  context: ChatContext;
  lastMessageAt?: Date | undefined;
}

export interface GroupParticipant {
  wid: string;
  displayName?: string;
  isAdmin: boolean;
  isSuperAdmin: boolean;
}

export interface GroupCapabilities {
  botIsMember: boolean;
  botIsAdmin: boolean;
  botIsSuperAdmin: boolean;
  canSend: boolean;
  canChangeInfo: boolean;
  canAddMembers: boolean;
  canRemoveMembers: boolean;
  canPromoteDemote: boolean;
  canDeleteMessages: boolean;
  canApproveMembers: boolean;
  canManageInvite: boolean;
  canSetSubject: boolean;
  canSetDescription: boolean;
}

export interface ScheduledEventInput {
  title: string;
  description?: string | undefined;
  location?: string | undefined;
  startsAt: Date;
  endsAt?: Date | undefined;
  timezone: string;
}

export interface PollVoteSelection {
  id?: string | undefined;
  name?: string | undefined;
  number?: number | undefined;
}

export interface PollVoteUpdate {
  pollWaMsgId: string;
  pollChatId?: string | undefined;
  voterWid: string;
  fromMe?: boolean | undefined;
  selectedOptions: PollVoteSelection[];
  selectedOptionIds: string[];
  selectedOptionNames: string[];
  selectedOptionNumbers: number[];
  interactedAt?: Date | undefined;
}

export type PollVoteReadbackCoverage = 'complete' | 'incomplete';

export interface PollVoteReadback {
  pollWaMsgId: string;
  coverage: PollVoteReadbackCoverage;
  source: string;
  votes: PollVoteUpdate[];
  reason?: string | undefined;
}

export interface NormalizedMessageLink {
  raw: string;
  url: string;
  hostname?: string | undefined;
}

export interface NormalizedMessageSnapshot {
  authorWid?: string | undefined;
  type: string;
  body: string;
  hasMedia: boolean;
  media?: NormalizedMessageMediaMetadata | undefined;
}

export interface NormalizedMessageReply {
  messageId: string;
  snapshot?: NormalizedMessageSnapshot | undefined;
}

export interface NormalizedMessageMention {
  wid: string;
  token: string;
  start?: number | undefined;
  length?: number | undefined;
}

export function mentionWids(
  message: Pick<NormalizedMessage, 'mentions'> | { mentions?: readonly NormalizedMessageMention[] | undefined }
): string[] {
  return [...new Set((message.mentions ?? []).map((mention) => mention.wid.trim()).filter(Boolean))];
}

export function mentionsFromWids(
  wids: readonly string[],
  body = ''
): NormalizedMessageMention[] {
  const mentions: NormalizedMessageMention[] = [];
  for (const wid of [...new Set(wids.map((value) => value.trim()).filter(Boolean))]) {
    const local = wid.split('@')[0]?.split(':')[0] ?? wid;
    const token = `@${local}`;
    const start = body.indexOf(token);
    mentions.push({
      wid,
      token,
      ...(start >= 0 ? { start, length: token.length } : {})
    });
  }
  return mentions;
}

export interface NormalizedMessageReaction {
  targetMessageId: string;
  emoji: string;
  removed: boolean;
  senderTimestamp?: Date | undefined;
}

export interface NormalizedMessage {
  id: string;
  chatId: string;
  authorWid: string;
  senderWid: string;
  senderDisplayName?: string | undefined;
  fromMe: boolean;
  timestamp: Date;
  type: string;
  body: string;
  payload?: JsonValue | undefined;
  hasMedia: boolean;
  media?: NormalizedMessageMediaMetadata | undefined;
  links: NormalizedMessageLink[];
  isForwarded?: boolean | undefined;
  isHistoryMessage?: boolean | undefined;
  historyBundleMessageId?: string | undefined;
  historyBundleSenderWid?: string | undefined;
  isEditedAfterReceivedAsHistory?: boolean | undefined;
  mediaMimeType?: string | undefined;
  replyTo?: NormalizedMessageReply | undefined;
  mentions: NormalizedMessageMention[];
  reaction?: NormalizedMessageReaction | undefined;
  context: ChatContext;
  transportProviderId?: TransportProviderRuntimeId | undefined;
  decodeStatus?: TransportMessageDecodeStatus | undefined;
  raw?: unknown | undefined;
}

export interface NormalizedParticipantChangeEvent {
  id: string;
  chatId: string;
  actorWid?: string | undefined;
  affectedWids: string[];
  action:
    | 'join'
    | 'leave'
    | 'add'
    | 'remove'
    | 'promote'
    | 'demote'
    | 'membership_request'
    | 'membership_approved'
    | 'membership_rejected'
    | 'unknown';
  timestamp: Date;
  raw?: unknown | undefined;
}

export interface TransportReadyInfo {
  displayName?: string | undefined;
  providerId?: TransportProviderRuntimeId | undefined;
}

export interface TransportEventHandlers {
  onQrCode?(qr: TransportQrCode): Promise<void> | void;
  onPairingCode?(code: string, providerId?: TransportProviderRuntimeId): Promise<void> | void;
  onPairingCodeError?(message: string): Promise<void> | void;
  onReady?(botWid: string, info?: TransportReadyInfo): Promise<void> | void;
  onDisconnected?(reason: string): Promise<void> | void;
  onMessage?(message: NormalizedMessage): Promise<void> | void;
  onPollVote?(vote: PollVoteUpdate): Promise<void> | void;
  onParticipantChange?(event: NormalizedParticipantChangeEvent): Promise<void> | void;
}

export interface TransportQrCode {
  value: string;
  receivedAt: string;
  matrix: string[];
  providerId?: TransportProviderRuntimeId | undefined;
}

export interface TransportPairingCode {
  code: string;
  upstreamAccepted: true;
  acceptedAt: string;
  acceptanceSource: string;
  acceptanceReference?: string | undefined;
}

export interface TransportAdapter {
  start(handlers: TransportEventHandlers): Promise<void>;
  stop(): Promise<void>;
  getTransportStatus?(): Promise<TransportStatusSnapshot>;
  getPrimaryProviderId?(): TransportProviderRuntimeId | undefined;
  setPrimaryProviderId?(providerId: TransportProviderRuntimeId): Promise<void>;
  prepareLink?(): Promise<void>;
  requestPairingCode?(phoneNumber?: string, showNotification?: boolean, intervalMs?: number): Promise<TransportPairingCode | void>;
  requestProviderPairingCode?(
    providerId: TransportProviderRuntimeId,
    phoneNumber?: string,
    showNotification?: boolean,
    intervalMs?: number
  ): Promise<string | void>;
  requestProviderQrCode?(providerId: TransportProviderRuntimeId): Promise<void>;
  requestProviderUnpair?(providerId: TransportProviderRuntimeId): Promise<void>;
  unpair?(): Promise<void>;
  sendText(chatId: string, text: string, options?: SendTextOptions): Promise<OutboundSendResult>;
  sendPoll(
    chatId: string,
    question: string,
    options: string[],
    config?: SendPollConfig
  ): Promise<OutboundSendResult>;
  validatePollContent(question: string, options: string[]): Promise<PollContentValidation>;
  getPrivateProbeStatuses?(): Promise<TransportPrivateProbeHealthReport>;
  getPollVotes(pollWaMsgId: string): Promise<PollVoteReadback>;
  syncChatHistory?(chatId: string): Promise<boolean>;
  prepareChatHistoryForArchive(chatId: string, options?: ChatHistoryPreparationOptions): Promise<ChatHistoryPreparationResult>;
  getChatMessages(chatId: string, options?: ChatMessageFetchOptions): Promise<NormalizedMessage[]>;
  getQuotedMessageChain?(message: NormalizedMessage, options?: QuotedMessageChainOptions): Promise<NormalizedMessage[]>;
  sendMedia(chatId: string, file: TransportFile, options?: SendMediaOptions): Promise<OutboundSendResult>;
  sendDocument(chatId: string, file: TransportFile, options?: SendDocumentOptions): Promise<OutboundSendResult>;
  downloadMedia(messageId: string): Promise<DownloadedMedia | null>;
  downloadProfilePicture?(wid: string): Promise<DownloadedMedia | null>;
  deleteMessage(messageId: string): Promise<void>;
  pinMessage(messageId: string, durationSeconds: number): Promise<void>;
  unpinMessage(messageId: string): Promise<void>;
  getCurrentBotWid(): Promise<string>;
  setAccountDisplayName(displayName: string): Promise<void>;
  getContactAliases(wid: string): Promise<string[]>;
  getKnownGroups(): Promise<KnownGroup[]>;
  getCommunityLinkedGroups(parentCommunityJid: string): Promise<CommunityLinkedGroup[]>;
  getKnownContacts(): Promise<KnownContact[]>;
  isKnownContact(wid: string): Promise<boolean>;
  saveContactToAddressBook(wid: string, displayName: string): Promise<void>;
  createGroup(title: string, participantWids: string[], options?: CreateGroupOptions): Promise<CreatedGroup>;
  createCommunity(title: string, options?: CreateCommunityOptions): Promise<CreatedCommunity>;
  deactivateCommunity(chatId: string): Promise<void>;
  getGroupMetadataSnapshot(chatId: string): Promise<GroupMetadataSnapshot>;
  getGroupParticipants(chatId: string): Promise<GroupParticipant[]>;
  getGroupCapabilities(chatId: string): Promise<GroupCapabilities>;
  canSendGroupHistoryBundle(chatId: string): Promise<boolean>;
  getKnownChats?(): Promise<KnownChat[]>;
  addParticipant(chatId: string, participantWid: string): Promise<void>;
  addParticipantsWithHistory(chatId: string, participantWids: string[], options: AddParticipantsWithHistoryOptions): Promise<AddParticipantsWithHistoryResult>;
  removeParticipant(chatId: string, participantWid: string): Promise<void>;
  promoteParticipant(chatId: string, participantWid: string): Promise<void>;
  demoteParticipant(chatId: string, participantWid: string): Promise<void>;
  setGroupMemberTag(chatId: string, tag: string): Promise<void>;
  approveMembershipRequest(chatId: string, participantWid: string): Promise<void>;
  rejectMembershipRequest(chatId: string, participantWid: string): Promise<void>;
  setGroupMessagesAdminsOnly(chatId: string, enabled: boolean): Promise<void>;
  setGroupInfoAdminsOnly(chatId: string, enabled: boolean): Promise<void>;
  setGroupAddMembersAdminsOnly(chatId: string, enabled: boolean): Promise<void>;
  setGroupMembershipApprovalMode(chatId: string, enabled: boolean): Promise<void>;
  setGroupDisappearingMessages(chatId: string, durationSeconds: number): Promise<void>;
  setGroupReportToAdminMode(chatId: string, enabled: boolean): Promise<void>;
  setCommunityMemberAddEveryoneAllowed(chatId: string, enabled: boolean): Promise<void>;
  setCommunityGroupCreateEveryoneAllowed(chatId: string, enabled: boolean): Promise<void>;
  setGroupSubject(chatId: string, subject: string): Promise<void>;
  setGroupDescription(chatId: string, description: string): Promise<void>;
  setGroupPicture(chatId: string, file: TransportFile): Promise<void>;
  deleteGroupPicture(chatId: string): Promise<void>;
  getGroupInviteCode(chatId: string): Promise<string | null>;
  revokeGroupInvite(chatId: string): Promise<string | null>;
  linkCommunityGroup(childGroupJid: string, parentCommunityJid: string, options?: CommunityLinkOptions): Promise<void>;
  unlinkCommunityGroup(childGroupJid: string, parentCommunityJid: string, options?: CommunityLinkOptions): Promise<void>;
  leaveGroup(chatId: string): Promise<void>;
  deleteChat(chatId: string): Promise<boolean>;
  sendScheduledEvent(chatId: string, event: ScheduledEventInput): Promise<OutboundSendResult | null>;
}

export class MockTransportAdapter implements TransportAdapter {
  private handlers: TransportEventHandlers = {};
  private sent: Array<{ chatId: string; kind: string; payload: unknown }> = [];
  private pollVotes = new Map<string, PollVoteUpdate[]>();
  private chatMessages = new Map<string, NormalizedMessage[]>();
  private createdGroupCounter = 0;

  constructor(
    private readonly botWid = 'bot@mock',
    private readonly groups: KnownGroup[] = [],
    private readonly contacts: KnownContact[] = [],
    private readonly pollLimits: PollCharacterLimits = {},
    private readonly contactAliases: Record<string, string[]> = {},
    private readonly groupMetadataSnapshots: Record<string, GroupMetadataSnapshot> = {},
    private readonly capabilities: GroupCapabilities = defaultMockGroupCapabilities()
  ) {}

  get sentMessages(): ReadonlyArray<{ chatId: string; kind: string; payload: unknown }> {
    return this.sent;
  }

  async start(handlers: TransportEventHandlers): Promise<void> {
    this.handlers = handlers;
    await handlers.onReady?.(this.botWid);
  }

  async stop(): Promise<void> {
    this.handlers = {};
  }

  async getTransportStatus(): Promise<TransportStatusSnapshot> {
    return {
      mode: 'mock',
      activeProviderId: 'mock',
      fallbackActive: false,
      components: [
        {
          providerId: 'mock',
          role: 'mock',
          ready: true,
          connected: true,
          state: 'mock',
          userWid: this.botWid
        }
      ]
    };
  }

  async injectMessage(message: NormalizedMessage): Promise<void> {
    await this.handlers.onMessage?.(message);
  }

  async injectPollVote(vote: PollVoteUpdate): Promise<void> {
    const existing = this.pollVotes.get(vote.pollWaMsgId) ?? [];
    this.pollVotes.set(vote.pollWaMsgId, [
      ...existing.filter((row) => row.voterWid !== vote.voterWid),
      vote
    ]);
    await this.handlers.onPollVote?.(vote);
  }

  async injectParticipantChange(event: NormalizedParticipantChangeEvent): Promise<void> {
    await this.handlers.onParticipantChange?.(event);
  }

  async sendText(chatId: string, text: string, options?: SendTextOptions): Promise<OutboundSendResult> {
    let messageId: string | undefined;
    for (const chunk of splitTransportText(text)) {
      const chunkOptions = mockSendTextOptions(options);
      this.sent.push({
        chatId,
        kind: 'text',
        payload: {
          text: chunk,
          ...(chunkOptions ? { options: chunkOptions } : {})
        }
      });
      messageId = mockOutboundMessageId(chatId, `mock-text-${this.sent.length}`, this.botWid);
    }
    return messageId ? { messageId, ...(options?.waitForServerAck ? { ack: 1 } : {}) } : {};
  }

  async sendPoll(chatId: string, question: string, options: string[], config?: SendPollConfig): Promise<OutboundSendResult> {
    this.sent.push({ chatId, kind: 'poll', payload: { question, options, config } });
    return { messageId: mockOutboundMessageId(chatId, `mock-poll-${this.sent.length}`, this.botWid) };
  }

  async validatePollContent(question: string, options: string[]): Promise<PollContentValidation> {
    return {
      titleFits: fitsCharacterLimit(question, this.pollLimits.titleMaxCharacters),
      optionsFit: options.every((option) => fitsCharacterLimit(option, this.pollLimits.optionMaxCharacters)),
      limits: this.pollLimits
    };
  }

  async getPrivateProbeStatuses(): Promise<TransportPrivateProbeHealthReport> {
    const generatedAt = new Date().toISOString();
    return {
      generatedAt,
      sessionReadyState: 'mock',
      whatsappWebJsVersion: 'mock',
      whatsappWebBuild: 'mock',
      probes: mockPrivateProbeIds().map((id) => ({
        id,
        risk: id.includes('unlink') || id.includes('invite.reset')
          ? 'dangerous-mutation'
          : id.includes('.set') || id.includes('.create') || id.includes('.request') || id.includes('.send')
            ? 'mutation'
            : 'read-only',
        modules: ['mock'],
        fallback: 'Mock transport probe.',
        status: 'available',
        lastCheckedAt: generatedAt
      }))
    };
  }

  async getPollVotes(pollWaMsgId: string): Promise<PollVoteReadback> {
    return {
      pollWaMsgId,
      coverage: 'complete',
      source: 'mock',
      votes: this.pollVotes.get(pollWaMsgId) ?? []
    };
  }

  async syncChatHistory(): Promise<boolean> {
    return false;
  }

  async prepareChatHistoryForArchive(chatId: string): Promise<ChatHistoryPreparationResult> {
    return {
      chatId,
      historySync: {
        requested: true,
        started: false
      },
      historyBundles: {
        chatId,
        scanned: 0,
        validBundleMessages: 0,
        invalidBundleMessages: 0,
        importedHistoryMessages: 0,
        processedBundleMessages: 0,
        failedBundleMessages: 0,
        errors: []
      }
    };
  }

  seedChatMessages(chatId: string, messages: NormalizedMessage[]): void {
    this.chatMessages.set(chatId, [...messages].sort(compareMessagesByTimestamp));
  }

  async getChatMessages(chatId: string, options: ChatMessageFetchOptions = {}): Promise<NormalizedMessage[]> {
    let messages = [...(this.chatMessages.get(chatId) ?? [])].sort(compareMessagesByTimestamp);
    if (options.fromMe !== undefined) {
      messages = messages.filter((message) => message.fromMe === options.fromMe);
    }
    if (options.limit !== undefined) {
      const limit = Math.max(0, Math.floor(options.limit));
      messages = messages.slice(Math.max(0, messages.length - limit));
    }
    return messages.map((message) => ({ ...message, timestamp: new Date(message.timestamp) }));
  }

  async getQuotedMessageChain(
    message: NormalizedMessage,
    options: QuotedMessageChainOptions = {}
  ): Promise<NormalizedMessage[]> {
    const maxDepth = Math.max(0, Math.floor(options.maxDepth ?? 6));
    if (!message.replyTo?.messageId || maxDepth === 0) {
      return [];
    }

    const messages = await this.getChatMessages(message.chatId, {
      limit: options.fetchLimit ?? 80
    });
    const byId = new Map<string, NormalizedMessage>();
    for (const candidate of messages) {
      byId.set(candidate.id, candidate);
    }

    const chain: NormalizedMessage[] = [];
    const seen = new Set<string>([message.id]);
    let nextId: string | undefined = message.replyTo.messageId;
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

    return chain.reverse().map((candidate) => ({
      ...candidate,
      timestamp: new Date(candidate.timestamp)
    }));
  }

  async sendDocument(chatId: string, file: TransportFile, options?: SendDocumentOptions): Promise<OutboundSendResult> {
    const cleanOptions = cleanSendOptions(options);
    this.sent.push({
      chatId,
      kind: 'document',
      payload: {
        filename: file.filename,
        mimeType: file.mimeType,
        ...(cleanOptions ? { options: cleanOptions } : {})
      }
    });
    return {
      messageId: mockOutboundMessageId(chatId, `mock-document-${this.sent.length}`, this.botWid),
      ...(options?.waitForServerAck ? { ack: 1 } : {})
    };
  }

  async sendMedia(chatId: string, file: TransportFile, options?: SendMediaOptions): Promise<OutboundSendResult> {
    this.sent.push({ chatId, kind: 'media', payload: { filename: file.filename, mimeType: file.mimeType, options } });
    return {
      messageId: mockOutboundMessageId(chatId, `mock-media-${this.sent.length}`, this.botWid),
      ...(options?.waitForServerAck ? { ack: 1 } : {})
    };
  }

  async downloadMedia(): Promise<DownloadedMedia | null> {
    return null;
  }

  async deleteMessage(messageId: string): Promise<void> {
    this.sent.push({ chatId: '', kind: 'deleteMessage', payload: { messageId } });
  }

  async pinMessage(messageId: string, durationSeconds: number): Promise<void> {
    this.sent.push({ chatId: '', kind: 'pinMessage', payload: { messageId, durationSeconds } });
  }

  async unpinMessage(messageId: string): Promise<void> {
    this.sent.push({ chatId: '', kind: 'unpinMessage', payload: { messageId } });
  }

  async getCurrentBotWid(): Promise<string> {
    return this.botWid;
  }

  async setAccountDisplayName(displayName: string): Promise<void> {
    const normalizedDisplayName = displayName.trim();
    if (!normalizedDisplayName) {
      throw new Error('displayName is required');
    }
    this.sent.push({
      chatId: this.botWid,
      kind: 'setAccountDisplayName',
      payload: { displayName: normalizedDisplayName }
    });
  }

  async getContactAliases(wid: string): Promise<string[]> {
    return unique([wid, ...(this.contactAliases[wid] ?? [])]);
  }

  async getKnownGroups(): Promise<KnownGroup[]> {
    return this.groups;
  }

  async getKnownChats(): Promise<KnownChat[]> {
    const groupNames = new Map(this.groups.map((group) => [group.chatId, group.displayName]));
    return unique([
      ...this.groups.map((group) => group.chatId),
      ...this.chatMessages.keys()
    ]).map((chatId) => {
      const messages = [...(this.chatMessages.get(chatId) ?? [])].sort(compareMessagesByTimestamp);
      const lastMessage = messages[messages.length - 1];
      return {
        chatId,
        ...(groupNames.get(chatId) ? { displayName: groupNames.get(chatId) } : {}),
        context: chatId.endsWith('@g.us') ? 'group' as const : 'private' as const,
        ...(lastMessage ? { lastMessageAt: new Date(lastMessage.timestamp) } : {})
      };
    });
  }

  async getCommunityLinkedGroups(parentCommunityJid: string): Promise<CommunityLinkedGroup[]> {
    return this.groups
      .filter((group) => this.groupMetadataSnapshots[group.chatId]?.linkedParent === parentCommunityJid)
      .map((group) => {
        const snapshot = this.groupMetadataSnapshots[group.chatId];
        return {
          ...group,
          ...(snapshot?.isCommunityAnnounce !== undefined ? { isCommunityAnnounce: snapshot.isCommunityAnnounce } : {}),
          ...(snapshot?.isCommunityAnnounce !== undefined ? { isDefaultSubgroup: snapshot.isCommunityAnnounce } : {})
        };
      });
  }

  async getKnownContacts(): Promise<KnownContact[]> {
    return this.contacts;
  }

  async isKnownContact(wid: string): Promise<boolean> {
    return wid === this.botWid || this.contacts.some((contact) => contact.wid === wid);
  }

  async saveContactToAddressBook(wid: string, displayName: string): Promise<void> {
    const normalizedDisplayName = displayName.trim();
    if (!wid.trim() || !normalizedDisplayName) {
      throw new Error('wid and displayName are required');
    }
    const existing = this.contacts.find((contact) => contact.wid === wid);
    if (existing) {
      existing.displayName = normalizedDisplayName;
    } else {
      this.contacts.push({ wid, displayName: normalizedDisplayName });
    }
    this.sent.push({
      chatId: wid,
      kind: 'saveContactToAddressBook',
      payload: { wid, displayName: normalizedDisplayName }
    });
  }

  async createGroup(title: string, participantWids: string[], options?: CreateGroupOptions): Promise<CreatedGroup> {
    this.createdGroupCounter += 1;
    const chatId = `mock-created-group-${this.createdGroupCounter}@g.us`;
    this.groups.push({ chatId, displayName: title });
    this.sent.push({ chatId, kind: 'createGroup', payload: { title, participantWids, options } });
    return {
      chatId,
      title,
      participants: Object.fromEntries(participantWids.map((participantWid) => [
        participantWid,
        {
          statusCode: 200,
          message: 'The participant was added successfully',
          isGroupCreator: false,
          isInviteV4Sent: false
        }
      ]))
    };
  }

  async createCommunity(title: string, options: CreateCommunityOptions = {}): Promise<CreatedCommunity> {
    this.createdGroupCounter += 1;
    const chatId = `mock-created-community-${this.createdGroupCounter}@g.us`;
    this.groups.push({ chatId, displayName: title });
    this.groupMetadataSnapshots[chatId] = {
      chatId,
      isCommunity: true,
      metadataKeys: ['mock'],
      source: 'chat.groupMetadata'
    };
    this.sent.push({ chatId, kind: 'createCommunity', payload: { title, options } });
    return {
      chatId,
      title,
      ...(options.description ? { description: options.description } : {})
    };
  }

  async deactivateCommunity(chatId: string): Promise<void> {
    this.sent.push({ chatId, kind: 'deactivateCommunity', payload: {} });
  }

  async getGroupMetadataSnapshot(chatId: string): Promise<GroupMetadataSnapshot> {
    return this.groupMetadataSnapshots[chatId] ?? {
      chatId,
      metadataKeys: [],
      source: 'not-found'
    };
  }

  async getGroupParticipants(): Promise<GroupParticipant[]> {
    return [];
  }

  async getGroupCapabilities(): Promise<GroupCapabilities> {
    return this.capabilities;
  }

  async canSendGroupHistoryBundle(): Promise<boolean> {
    return true;
  }

  async addParticipant(chatId: string, participantWid: string): Promise<void> {
    this.sent.push({ chatId, kind: 'addParticipant', payload: { participantWid } });
  }

  async addParticipantsWithHistory(chatId: string, participantWids: string[], options: AddParticipantsWithHistoryOptions): Promise<AddParticipantsWithHistoryResult> {
    this.sent.push({ chatId, kind: 'addParticipantsWithHistory', payload: { participantWids, options } });
    return {
      chatId,
      participants: participantWids.map((participantWid) => ({
        participantWid,
        code: 200,
        message: 'The participant was added successfully',
        isInviteV4Sent: false,
        historyRequested: true
      })),
      history: {
        selectedMessageCount: options.selectedMessageCount,
        requestedParticipantWids: participantWids,
        historyReceiverCount: participantWids.length,
        nonHistoryReceiverCount: 0
      }
    };
  }

  async removeParticipant(chatId: string, participantWid: string): Promise<void> {
    this.sent.push({ chatId, kind: 'removeParticipant', payload: { participantWid } });
  }

  async promoteParticipant(chatId: string, participantWid: string): Promise<void> {
    this.sent.push({ chatId, kind: 'promoteParticipant', payload: { participantWid } });
  }

  async demoteParticipant(chatId: string, participantWid: string): Promise<void> {
    this.sent.push({ chatId, kind: 'demoteParticipant', payload: { participantWid } });
  }

  async setGroupMemberTag(chatId: string, tag: string): Promise<void> {
    this.sent.push({ chatId, kind: 'setGroupMemberTag', payload: { tag } });
  }

  async approveMembershipRequest(chatId: string, participantWid: string): Promise<void> {
    this.sent.push({ chatId, kind: 'approveMembershipRequest', payload: { participantWid } });
  }

  async rejectMembershipRequest(chatId: string, participantWid: string): Promise<void> {
    this.sent.push({ chatId, kind: 'rejectMembershipRequest', payload: { participantWid } });
  }

  async setGroupMessagesAdminsOnly(chatId: string, enabled: boolean): Promise<void> {
    this.sent.push({ chatId, kind: 'setGroupMessagesAdminsOnly', payload: { enabled } });
  }

  async setGroupInfoAdminsOnly(chatId: string, enabled: boolean): Promise<void> {
    this.sent.push({ chatId, kind: 'setGroupInfoAdminsOnly', payload: { enabled } });
  }

  async setGroupAddMembersAdminsOnly(chatId: string, enabled: boolean): Promise<void> {
    this.sent.push({ chatId, kind: 'setGroupAddMembersAdminsOnly', payload: { enabled } });
  }

  async setGroupMembershipApprovalMode(chatId: string, enabled: boolean): Promise<void> {
    this.sent.push({ chatId, kind: 'setGroupMembershipApprovalMode', payload: { enabled } });
  }

  async setGroupDisappearingMessages(chatId: string, durationSeconds: number): Promise<void> {
    this.sent.push({ chatId, kind: 'setGroupDisappearingMessages', payload: { durationSeconds } });
  }

  async setGroupReportToAdminMode(chatId: string, enabled: boolean): Promise<void> {
    this.sent.push({ chatId, kind: 'setGroupReportToAdminMode', payload: { enabled } });
  }

  async setCommunityMemberAddEveryoneAllowed(chatId: string, enabled: boolean): Promise<void> {
    this.sent.push({ chatId, kind: 'setCommunityMemberAddEveryoneAllowed', payload: { enabled } });
  }

  async setCommunityGroupCreateEveryoneAllowed(chatId: string, enabled: boolean): Promise<void> {
    this.sent.push({ chatId, kind: 'setCommunityGroupCreateEveryoneAllowed', payload: { enabled } });
  }

  async setGroupSubject(chatId: string, subject: string): Promise<void> {
    this.sent.push({ chatId, kind: 'setGroupSubject', payload: { subject } });
  }

  async setGroupDescription(chatId: string, description: string): Promise<void> {
    this.sent.push({ chatId, kind: 'setGroupDescription', payload: { description } });
  }

  async setGroupPicture(chatId: string, file: TransportFile): Promise<void> {
    this.sent.push({ chatId, kind: 'setGroupPicture', payload: { filename: file.filename, mimeType: file.mimeType } });
  }

  async deleteGroupPicture(chatId: string): Promise<void> {
    this.sent.push({ chatId, kind: 'deleteGroupPicture', payload: {} });
  }

  async getGroupInviteCode(chatId: string): Promise<string | null> {
    this.sent.push({ chatId, kind: 'getGroupInviteCode', payload: {} });
    return 'mock-invite-code';
  }

  async revokeGroupInvite(chatId: string): Promise<string | null> {
    this.sent.push({ chatId, kind: 'revokeGroupInvite', payload: {} });
    return 'mock-invite-code';
  }

  async linkCommunityGroup(childGroupJid: string, parentCommunityJid: string): Promise<void> {
    this.sent.push({ chatId: parentCommunityJid, kind: 'linkCommunityGroup', payload: { childGroupJid } });
    const group = this.groups.find((knownGroup) => knownGroup.chatId === childGroupJid);
    if (!group) {
      this.groups.push({ chatId: childGroupJid, displayName: childGroupJid });
    }
    this.groupMetadataSnapshots[childGroupJid] = {
      ...(this.groupMetadataSnapshots[childGroupJid] ?? { chatId: childGroupJid, metadataKeys: [], source: 'chat.groupMetadata' }),
      chatId: childGroupJid,
      linkedParent: parentCommunityJid,
      metadataKeys: unique([...(this.groupMetadataSnapshots[childGroupJid]?.metadataKeys ?? []), 'linkedParent']),
      source: 'chat.groupMetadata'
    };
  }

  async unlinkCommunityGroup(childGroupJid: string, parentCommunityJid: string): Promise<void> {
    this.sent.push({ chatId: parentCommunityJid, kind: 'unlinkCommunityGroup', payload: { childGroupJid } });
    const snapshot = this.groupMetadataSnapshots[childGroupJid];
    if (snapshot?.linkedParent === parentCommunityJid) {
      const metadataKeys = snapshot.metadataKeys.filter((key) => key !== 'linkedParent');
      const withoutLinkedParent = { ...snapshot };
      delete withoutLinkedParent.linkedParent;
      this.groupMetadataSnapshots[childGroupJid] = {
        ...withoutLinkedParent,
        metadataKeys
      };
    }
  }

  async leaveGroup(chatId: string): Promise<void> {
    this.sent.push({ chatId, kind: 'leaveGroup', payload: {} });
  }

  async deleteChat(chatId: string): Promise<boolean> {
    this.sent.push({ chatId, kind: 'deleteChat', payload: {} });
    const index = this.groups.findIndex((group) => group.chatId === chatId);
    if (index >= 0) {
      this.groups.splice(index, 1);
    }
    return true;
  }

  async sendScheduledEvent(chatId: string, event: ScheduledEventInput): Promise<OutboundSendResult | null> {
    this.sent.push({ chatId, kind: 'scheduledEvent', payload: event });
    return { messageId: mockOutboundMessageId(chatId, `mock-event-${this.sent.length}`, this.botWid) };
  }
}

function mockOutboundMessageId(chatId: string, stanzaId: string, botWid: string): string {
  return serializeWhatsAppMessageKey({
    fromMe: true,
    remoteChatId: chatId,
    stanzaId,
    ...(chatId.endsWith('@g.us') ? { participantWid: botWid } : {})
  }) ?? stanzaId;
}

function fitsCharacterLimit(value: string, maxCharacters: number | undefined): boolean {
  return maxCharacters === undefined || Array.from(value).length <= maxCharacters;
}

function mockSendTextOptions(options: SendTextOptions | undefined): SendTextOptions | undefined {
  const chunkOptions: SendTextOptions = {
    ...(options?.quotePolicy ? { quotePolicy: options.quotePolicy } : {}),
    ...(options?.quotedMessageId ? { quotedMessageId: options.quotedMessageId } : {}),
    ...(options?.mentionedWids?.length ? { mentionedWids: options.mentionedWids } : {}),
    ...(options?.requiredRemoteChatId ? { requiredRemoteChatId: options.requiredRemoteChatId } : {}),
    ...(options?.waitForServerAck ? { waitForServerAck: options.waitForServerAck } : {}),
    ...(options?.deliveryAckTimeoutMs ? { deliveryAckTimeoutMs: options.deliveryAckTimeoutMs } : {}),
    ...(options?.privateDeliveryFallback ? { privateDeliveryFallback: options.privateDeliveryFallback } : {})
  };
  return Object.keys(chunkOptions).length > 0 ? chunkOptions : undefined;
}

function cleanSendOptions(options: SendDocumentOptions | undefined): SendDocumentOptions | undefined {
  const clean: SendDocumentOptions = {
    ...(options?.quotePolicy ? { quotePolicy: options.quotePolicy } : {}),
    ...(options?.quotedMessageId ? { quotedMessageId: options.quotedMessageId } : {}),
    ...(options?.mentionedWids?.length ? { mentionedWids: options.mentionedWids } : {}),
    ...(options?.requiredRemoteChatId ? { requiredRemoteChatId: options.requiredRemoteChatId } : {}),
    ...(options?.waitForServerAck ? { waitForServerAck: options.waitForServerAck } : {}),
    ...(options?.deliveryAckTimeoutMs ? { deliveryAckTimeoutMs: options.deliveryAckTimeoutMs } : {}),
    ...(options?.privateDeliveryFallback ? { privateDeliveryFallback: options.privateDeliveryFallback } : {}),
    ...(options?.caption ? { caption: options.caption } : {})
  };
  return Object.keys(clean).length > 0 ? clean : undefined;
}

function compareMessagesByTimestamp(left: NormalizedMessage, right: NormalizedMessage): number {
  return left.timestamp.getTime() - right.timestamp.getTime();
}

function defaultMockGroupCapabilities(): GroupCapabilities {
  return {
    botIsMember: true,
    botIsAdmin: true,
    botIsSuperAdmin: false,
    canSend: true,
    canChangeInfo: true,
    canAddMembers: true,
    canRemoveMembers: true,
    canPromoteDemote: true,
    canDeleteMessages: true,
    canApproveMembers: true,
    canManageInvite: true,
    canSetSubject: true,
    canSetDescription: true
  };
}

function mockPrivateProbeIds(): string[] {
  return [
    'session.webVersion.read',
    'session.pairingCode.request',
    'poll.limits.detect',
    'metadata.chatModel.read',
    'metadata.groupCollection.read',
    'community.linkedGroups.list',
    'community.create',
    'community.group.unlink',
    'community.group.link',
    'group.create',
    'group.invite.reset',
    'group.historyBundle.check',
    'group.historyBundle.inspect',
    'group.historyBundle.process',
    'group.historyBundle.send',
    'group.property.set'
  ];
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}
