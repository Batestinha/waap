import { serializeWhatsAppMessageKey } from '../../src/platform/transport/messageIds';
import { splitTransportText, transportIdempotencyKeyForPart } from '../../src/platform/transport/textChunking';
import { preparePollContent } from '../../src/platform/transport/pollContract';
import type { GroupParticipantIdentityEvidence } from '../../src/platform/identity/groupParticipantIdentityEvidence';
import type {
  AddParticipantResult,
  RequiredGroupCreatorAddResult,
  RequiredGroupCreatorAddClaim,
  AddParticipantsWithHistoryOptions,
  AddParticipantsWithHistoryResult,
  SendGroupHistoryBundleOptions,
  SendGroupHistoryBundleResult,
  ChatHistoryPreparationResult,
  ChatMessageFetchOptions,
  CommunityGroupSuggestion,
  CommunityGroupSuggestionRejectionResult,
  CommunityLinkedGroup,
  CommunityPendingInviteV4ClearResult,
  CommunitySubgroupLinkProbe,
  CommunitySubgroupLinkRearmResult,
  CreateCommunityOptions,
  CreatedCommunity,
  CreatedCommunitySubgroupCandidate,
  CreatedGroup,
  CreateGroupOptions,
  DownloadMediaToFileOptions,
  DownloadMediaToFileResult,
  DownloadedMedia,
  GroupCapabilities,
  GroupMetadataSnapshot,
  GroupParticipant,
  GroupSettingsPatch,
  GroupSettingsField,
  GroupSettingsReconciliationResult,
  KnownChat,
  KnownContact,
  KnownGroup,
  NormalizedMessage,
  NormalizedParticipantChangeEvent,
  OutboundSendResult,
  PendingInviteV4ProviderEvidence,
  PollVoteReadback,
  PollVoteReadbackOptions,
  PollVoteEvent,
  PollVoteUpdate,
  ScheduledEventInput,
  SendDocumentOptions,
  SendMediaOptions,
  SendPollConfig,
  SendTextOptions,
  TransportAdapter,
  TransportEventHandlers,
  TransportFile,
  TransportMessageObservationKind,
  TransportPrivateProbeHealthReport,
  TransportStatusSnapshot,
  WhatsAppUserProfileNames,
  QuotedMessageChainOptions
} from '../../src/platform/transport/transportTypes';

export class MockTransportAdapter implements TransportAdapter {
  private handlers: TransportEventHandlers = {};
  private sent: Array<{ chatId: string; kind: string; payload: unknown }> = [];
  private pollVotes = new Map<string, PollVoteUpdate[]>();
  private chatMessages = new Map<string, NormalizedMessage[]>();
  private createdGroupCounter = 0;
  private groupParticipantWids = new Map<string, Set<string>>();
  membershipRequests: Array<{ wid: string; requestedAt: string }> = [];

  constructor(
    private readonly botWid = 'bot@mock',
    private readonly groups: KnownGroup[] = [],
    private readonly contacts: KnownContact[] = [],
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
      mode: 'hybrid',
      activeProviderId: 'mock',
      fallbackActive: false,
      components: [
        {
          providerId: 'mock',
          role: 'primary',
          ready: true,
          connected: true,
          state: 'ready',
          userWid: this.botWid
        }
      ]
    };
  }

  async injectMessage(
    message: NormalizedMessage,
    kind: TransportMessageObservationKind = 'content',
    sourceEventId: string = message.id
  ): Promise<void> {
    await this.handlers.onMessage?.({ sourceEventId, kind, message });
  }

  async injectPollVote(vote: PollVoteEvent): Promise<void> {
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
    const chunks = splitTransportText(text);
    for (const [index, chunk] of chunks.entries()) {
      const chunkKey = chunks.length > 1
        ? transportIdempotencyKeyForPart(options?.idempotencyKey, `chunk:${index}`)
        : options?.idempotencyKey;
      const chunkOptions = mockSendTextOptions(
        chunkKey && chunkKey !== options?.idempotencyKey
          ? { ...options, idempotencyKey: chunkKey }
          : options
      );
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
    const content = preparePollContent(question, options);
    const targetChatId = config?.requiredRemoteChatId ?? chatId;
    this.sent.push({ chatId: targetChatId, kind: 'poll', payload: { ...content, config } });
    return { messageId: mockOutboundMessageId(targetChatId, `mock-poll-${this.sent.length}`, this.botWid) };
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

  async getPollVotes(
    pollWaMsgId: string,
    options?: PollVoteReadbackOptions
  ): Promise<PollVoteReadback> {
    if (options?.asOf) {
      return {
        pollWaMsgId,
        coverage: 'incomplete',
        source: 'mock',
        votes: [],
        reason: 'historical_poll_readback_unsupported'
      };
    }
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

  async sendStickerPack(chatId: string, pack: { id: string; name: string; stickers: Array<{ file: TransportFile }> }, options?: Record<string, unknown>): Promise<OutboundSendResult> {
    this.sent.push({ chatId, kind: 'sticker-pack', payload: { id: pack.id, name: pack.name, stickers: pack.stickers.map((s) => s.file.filename), options } } as never);
    return { messageId: mockOutboundMessageId(chatId, `mock-pack-${this.sent.length}`, this.botWid) };
  }

  async sendContacts(chatId: string, contacts: Array<{ name: string; phones: string[] }>, options?: Record<string, unknown>): Promise<OutboundSendResult> {
    this.sent.push({ chatId, kind: 'contacts', payload: { names: contacts.map((contact) => contact.name), options } } as never);
    return { messageId: mockOutboundMessageId(chatId, `mock-contacts-${this.sent.length}`, this.botWid) };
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

  async downloadMediaToFile(
    _messageId: string,
    _destinationPath: string,
    _options?: DownloadMediaToFileOptions
  ): Promise<DownloadMediaToFileResult> {
    return { ok: false, reason: 'not-found' };
  }

  async deleteMessage(messageId: string): Promise<import('../../src/platform/transport/transportTypes').MessageDeletionResult> {
    this.sent.push({ chatId: '', kind: 'deleteMessage', payload: { messageId } });
    return { status: 'confirmed', provider: 'mock' };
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

  async listCommunityGroupSuggestions(
    _communityJid: string,
    _joinedSubgroupHintJid: string
  ): Promise<CommunityGroupSuggestion[]> {
    return [];
  }

  async rejectCommunityGroupSuggestion(
    suggestion: CommunityGroupSuggestion,
    _joinedSubgroupHintJid: string
  ): Promise<CommunityGroupSuggestionRejectionResult> {
    this.sent.push({
      chatId: suggestion.communityJid,
      kind: 'rejectCommunityGroupSuggestion',
      payload: suggestion
    });
    return { status: 'rejected' };
  }

  async getKnownContacts(): Promise<KnownContact[]> {
    return this.contacts;
  }

  async getUserProfileNames(wids: string[]): Promise<WhatsAppUserProfileNames[]> {
    return [...new Set(wids.map((wid) => wid.trim()).filter(Boolean))].map((wid) => ({ wid }));
  }

  async isKnownContact(wid: string): Promise<boolean> {
    return wid === this.botWid || this.contacts.some((contact) => contact.wid === wid);
  }

  async saveContactToAddressBook(wid: string, contactName: string): Promise<void> {
    const normalizedContactName = contactName.trim();
    if (!wid.trim() || !normalizedContactName) {
      throw new Error('wid and contactName are required');
    }
    const existing = this.contacts.find((contact) => contact.wid === wid);
    if (existing) {
      existing.displayName = normalizedContactName;
    } else {
      this.contacts.push({ wid, displayName: normalizedContactName });
    }
    this.sent.push({
      chatId: wid,
      kind: 'saveContactToAddressBook',
      payload: { wid, contactName: normalizedContactName }
    });
  }

  async createGroup(title: string, participantWids: string[], options?: CreateGroupOptions): Promise<CreatedGroup> {
    this.createdGroupCounter += 1;
    const chatId = `mock-created-group-${this.createdGroupCounter}@g.us`;
    this.groups.push({ chatId, displayName: title });
    this.groupParticipantWids.set(chatId, new Set(participantWids));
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

  async createCommunitySubgroupCandidate(
    title: string,
    parentCommunityJid: string,
    creatorEvidence: GroupParticipantIdentityEvidence
  ): Promise<CreatedCommunitySubgroupCandidate> {
    const creatorWid = creatorEvidence.providerTargets.baileys;
    this.createdGroupCounter += 1;
    const chatId = `mock-created-community-subgroup-${this.createdGroupCounter}@g.us`;
    this.groups.push({ chatId, displayName: title });
    this.groupParticipantWids.set(chatId, new Set([creatorWid]));
    this.groupMetadataSnapshots[chatId] = {
      chatId,
      metadataKeys: [],
      source: 'chat.groupMetadata'
    };
    this.sent.push({
      chatId: parentCommunityJid,
      kind: 'createCommunitySubgroupCandidate',
      payload: { childGroupJid: chatId, title, creatorEvidence }
    });
    return {
      chatId,
      title,
      participants: {
        [creatorWid]: {
          isGroupCreator: false,
          isInviteV4Sent: false
        }
      },
      intendedParentCommunityJid: parentCommunityJid,
      requiredCreator: {
        identityId: creatorEvidence.identityId,
        participantWid: creatorWid,
        evidenceDigest: creatorEvidence.evidenceDigest
      }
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
    const metadata = this.groupMetadataSnapshots[chatId];
    if (metadata) {
      this.groupMetadataSnapshots[chatId] = {
        ...metadata,
        isCommunity: false
      };
    }
  }

  async getGroupMetadataSnapshot(chatId: string): Promise<GroupMetadataSnapshot> {
    return this.groupMetadataSnapshots[chatId] ?? {
      chatId,
      metadataKeys: [],
      source: 'not-found'
    };
  }

  async getGroupParticipants(chatId: string): Promise<GroupParticipant[]> {
    return [...(this.groupParticipantWids.get(chatId) ?? [])].map((wid) => ({
      wid,
      isAdmin: false,
      isSuperAdmin: false
    }));
  }

  async getGroupCapabilities(): Promise<GroupCapabilities> {
    return this.capabilities;
  }

  async canSendGroupHistoryBundle(): Promise<boolean> {
    return true;
  }

  async addParticipant(chatId: string, participantWid: string): Promise<AddParticipantResult> {
    this.sent.push({ chatId, kind: 'addParticipant', payload: { participantWid } });
    const participants = this.groupParticipantWids.get(chatId) ?? new Set<string>();
    participants.add(participantWid);
    this.groupParticipantWids.set(chatId, participants);
    return {
      participantWid,
      status: 'added',
      statusCode: 200,
      isInviteV4Sent: false
    };
  }

  async claimRequiredGroupCreatorAdd(
    _chatId: string,
    creatorEvidence: GroupParticipantIdentityEvidence,
    _idempotencyKey: string,
    _mode: 'create_or_rearm' | 'rearm_existing_only'
  ): Promise<RequiredGroupCreatorAddClaim> {
    return {
      status: 'claimed_pre_execute',
      creatorIdentityId: creatorEvidence.identityId,
      providerWid: creatorEvidence.providerTargets.whatsmeow,
      claimToken: 'mock-required-creator-claim'
    };
  }

  async addRequiredGroupCreatorOnce(
    chatId: string,
    creatorIdentityId: string,
    providerWid: string,
    _idempotencyKey: string,
    _claimToken: string
  ): Promise<RequiredGroupCreatorAddResult> {
    const result = await this.addParticipant(chatId, providerWid);
    return {
      creatorIdentityId,
      providerWid: result.participantWid,
      status: result.status,
      ...(result.statusCode !== undefined ? { statusCode: result.statusCode } : {}),
      ...(result.message !== undefined ? { message: result.message } : {}),
      isInviteV4Sent: result.isInviteV4Sent,
      replayed: false
    };
  }

  async sendGroupHistoryBundle(
    chatId: string,
    participantWids: string[],
    options: SendGroupHistoryBundleOptions
  ): Promise<SendGroupHistoryBundleResult> {
    this.sent.push({ chatId, kind: 'sendGroupHistoryBundle', payload: { participantWids, options } });
    return {
      chatId,
      selectedMessageCount: options.selectedMessageCount,
      requestedParticipantWids: participantWids,
      historyReceiverCount: participantWids.length,
      nonHistoryReceiverCount: 0
    };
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

  async getGroupMembershipRequests(): Promise<Array<{ wid: string; requestedAt: string }>> {
    return this.membershipRequests.map((request) => ({ ...request }));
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

  async setGroupInviteLinkAdminsOnly(chatId: string, enabled: boolean): Promise<void> {
    this.sent.push({ chatId, kind: 'setGroupInviteLinkAdminsOnly', payload: { enabled } });
  }

  async setGroupMembershipApprovalMode(chatId: string, enabled: boolean): Promise<void> {
    this.sent.push({ chatId, kind: 'setGroupMembershipApprovalMode', payload: { enabled } });
  }

  async setGroupDisappearingMessages(chatId: string, durationSeconds: number): Promise<void> {
    this.sent.push({ chatId, kind: 'setGroupDisappearingMessages', payload: { durationSeconds } });
  }

  async reconcileGroupSettings(
    chatId: string,
    settings: GroupSettingsPatch
  ): Promise<GroupSettingsReconciliationResult> {
    this.sent.push({ chatId, kind: 'reconcileGroupSettings', payload: { settings } });
    return {
      changedFields: groupSettingsFields(settings),
      unchangedFields: []
    };
  }

  async setGroupReportToAdminMode(chatId: string, enabled: boolean): Promise<void> {
    this.sent.push({ chatId, kind: 'setGroupReportToAdminMode', payload: { enabled } });
  }

  async setGroupHistoryShareMode(chatId: string, mode: 'all_member_share' | 'admin_share'): Promise<void> {
    this.sent.push({ chatId, kind: 'setGroupHistoryShareMode', payload: { mode } });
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

  async probeCommunitySubgroupLink(
    childGroupJid: string,
    parentCommunityJid: string,
    expectedParticipantEvidence: readonly GroupParticipantIdentityEvidence[] = []
  ): Promise<CommunitySubgroupLinkProbe> {
    const childSnapshot = this.groupMetadataSnapshots[childGroupJid];
    const parentSnapshot = this.groupMetadataSnapshots[parentCommunityJid];
    const childParticipantJids = (await this.getGroupParticipants(childGroupJid)).map((participant) => participant.wid);
    const groupProbe = (
      requestedJid: string,
      snapshot: GroupMetadataSnapshot | undefined,
      participantJids: string[]
    ) => ({
      requestedJid,
      observedJid: snapshot?.chatId ?? requestedJid,
      subject: snapshot?.displayName ?? null,
      isCommunity: snapshot?.isCommunity ?? false,
      isCommunityAnnounce: snapshot?.isCommunityAnnounce ?? false,
      linkedParent: snapshot?.linkedParent ?? null,
      addressingMode: null,
      joinApprovalMode: null,
      participants: participantJids.map((jid) => ({ jid })),
      botParticipantJid: this.botWid,
      botIsAdmin: true,
      botIsSuperAdmin: true,
      metadataError: null
    });
    return {
      observedAt: new Date().toISOString(),
      childGroupJid,
      parentCommunityJid,
      readyForMutation: true,
      blockers: [],
      child: groupProbe(childGroupJid, childSnapshot, childParticipantJids),
      parent: groupProbe(parentCommunityJid, parentSnapshot, []),
      expectedParticipantIdentities: expectedParticipantEvidence.map((evidence) => ({
        identityId: evidence.identityId,
        evidenceDigest: evidence.evidenceDigest,
        providerJid: evidence.providerTargets.baileys
      })),
      missingExpectedParticipantIdentityIds: expectedParticipantEvidence
        .filter((evidence) => !evidence.correlationWids.some((wid) => childParticipantJids.includes(wid)))
        .map((evidence) => evidence.identityId),
      pendingInviteV4: { serverQueryable: false, source: 'client_store_only' }
    };
  }

  async rearmNeverAttemptedCommunitySubgroupLink(
    childGroupJid: string,
    parentCommunityJid: string
  ): Promise<CommunitySubgroupLinkRearmResult> {
    this.sent.push({
      chatId: parentCommunityJid,
      kind: 'rearmNeverAttemptedCommunitySubgroupLink',
      payload: { childGroupJid }
    });
    return {
      childGroupJid,
      parentCommunityJid,
      recoveryDisposition: 'mutation_allowed',
      mutationDisposition: 'not_attempted',
      evidence: {
        attempt: 1,
        childParentCommunityJid: null,
        parentListsChild: false
      }
    };
  }

  async clearCommunityPendingInviteV4Participants(
    childGroupJid: string,
    participantEvidence: readonly GroupParticipantIdentityEvidence[]
  ): Promise<CommunityPendingInviteV4ClearResult> {
    this.sent.push({
      chatId: childGroupJid,
      kind: 'clearCommunityPendingInviteV4Participants',
      payload: { participantEvidence }
    });
    return {
      childGroupJid,
      participants: participantEvidence.map((evidence) => ({
        identityId: evidence.identityId,
        requestedWid: evidence.providerTargets.baileys,
        observed: { jid: evidence.providerTargets.baileys },
        status: 'already_absent' as const
      }))
    };
  }

  async linkCommunityGroup(
    childGroupJid: string,
    parentCommunityJid: string,
    expectedParticipantEvidence: readonly GroupParticipantIdentityEvidence[] = [],
    pendingInviteV4ProviderEvidence: readonly PendingInviteV4ProviderEvidence[] = []
  ): Promise<void> {
    this.sent.push({
      chatId: parentCommunityJid,
      kind: 'linkCommunityGroup',
      payload: { childGroupJid, expectedParticipantEvidence, pendingInviteV4ProviderEvidence }
    });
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
    const index = this.groups.findIndex((group) => group.chatId === chatId);
    if (index >= 0) {
      this.groups.splice(index, 1);
    }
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

function mockSendTextOptions(options: SendTextOptions | undefined): SendTextOptions | undefined {
  const chunkOptions: SendTextOptions = {
    ...(options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(options?.quotePolicy ? { quotePolicy: options.quotePolicy } : {}),
    ...(options?.quotedMessageId ? { quotedMessageId: options.quotedMessageId } : {}),
    ...(options?.mentionAll ? { mentionAll: true } : {}),
    ...(options?.groupMentions?.length ? { groupMentions: options.groupMentions } : {}),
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
    ...(options?.idempotencyKey ? { idempotencyKey: options.idempotencyKey } : {}),
    ...(options?.quotePolicy ? { quotePolicy: options.quotePolicy } : {}),
    ...(options?.quotedMessageId ? { quotedMessageId: options.quotedMessageId } : {}),
    ...(options?.mentionAll ? { mentionAll: true } : {}),
    ...(options?.groupMentions?.length ? { groupMentions: options.groupMentions } : {}),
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

function groupSettingsFields(settings: GroupSettingsPatch): GroupSettingsField[] {
  const fields: GroupSettingsField[] = [];
  if (settings.description !== undefined) fields.push('description');
  if (settings.disappearingMessagesSeconds !== undefined) fields.push('disappearing_messages');
  if (settings.infoAdminsOnly !== undefined) fields.push('info_admins_only');
  if (settings.messagesAdminsOnly !== undefined) fields.push('messages_admins_only');
  if (settings.addMembersAdminsOnly !== undefined) fields.push('add_members_admins_only');
  if (settings.inviteLinkAdminsOnly !== undefined) fields.push('invite_link_admins_only');
  if (settings.membershipApproval !== undefined) fields.push('membership_approval');
  return fields;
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
  return ['group.historyBundle.check'];
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}
