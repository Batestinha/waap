export type ChatContext = 'private' | 'group';

export interface OutboundSendResult {
  messageId?: string;
}

export interface SendTextOptions {
  quotedMessageId?: string | undefined;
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

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

export interface GroupMetadataSnapshot {
  chatId: string;
  linkedParent?: string | undefined;
  isCommunity?: boolean | undefined;
  isCommunityAnnounce?: boolean | undefined;
  metadataKeys: string[];
  source: 'chat.groupMetadata' | 'pupPage.WWebJS.getChatModel' | 'pupPage.groupMetadataCollection' | 'not-found';
  raw?: JsonValue | undefined;
}

export interface KnownContact {
  wid: string;
  displayName?: string | undefined;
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
  canSend: boolean;
  canChangeInfo: boolean;
  canAddMembers: boolean;
  canRemoveMembers: boolean;
  canPromoteDemote: boolean;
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
  hasMedia: boolean;
  quotedMsgId?: string | undefined;
  mentionedWids: string[];
  context: ChatContext;
  raw?: unknown | undefined;
}

export interface TransportEventHandlers {
  onReady?(botWid: string): Promise<void> | void;
  onDisconnected?(reason: string): Promise<void> | void;
  onMessage?(message: NormalizedMessage): Promise<void> | void;
  onPollVote?(vote: PollVoteUpdate): Promise<void> | void;
}

export interface TransportAdapter {
  start(handlers: TransportEventHandlers): Promise<void>;
  stop(): Promise<void>;
  sendText(chatId: string, text: string, options?: SendTextOptions): Promise<OutboundSendResult>;
  sendPoll(
    chatId: string,
    question: string,
    options: string[],
    config?: SendPollConfig
  ): Promise<OutboundSendResult>;
  validatePollContent(question: string, options: string[]): Promise<PollContentValidation>;
  getPollVotes(pollWaMsgId: string): Promise<PollVoteUpdate[]>;
  sendDocument(chatId: string, file: TransportFile, options?: SendTextOptions): Promise<OutboundSendResult>;
  downloadMedia(messageId: string): Promise<DownloadedMedia | null>;
  getCurrentBotWid(): Promise<string>;
  getContactAliases(wid: string): Promise<string[]>;
  getKnownGroups(): Promise<KnownGroup[]>;
  getKnownContacts(): Promise<KnownContact[]>;
  isKnownContact(wid: string): Promise<boolean>;
  getGroupMetadataSnapshot(chatId: string): Promise<GroupMetadataSnapshot>;
  getGroupParticipants(chatId: string): Promise<GroupParticipant[]>;
  getGroupCapabilities(chatId: string): Promise<GroupCapabilities>;
  removeParticipant(chatId: string, participantWid: string): Promise<void>;
  setGroupMessagesAdminsOnly(chatId: string, enabled: boolean): Promise<void>;
  setGroupInfoAdminsOnly(chatId: string, enabled: boolean): Promise<void>;
  revokeGroupInvite(chatId: string): Promise<string | null>;
  sendScheduledEvent(chatId: string, event: ScheduledEventInput): Promise<OutboundSendResult | null>;
}

export class MockTransportAdapter implements TransportAdapter {
  private handlers: TransportEventHandlers = {};
  private sent: Array<{ chatId: string; kind: string; payload: unknown }> = [];
  private pollVotes = new Map<string, PollVoteUpdate[]>();

  constructor(
    private readonly botWid = 'bot@mock',
    private readonly groups: KnownGroup[] = [],
    private readonly contacts: KnownContact[] = [],
    private readonly pollLimits: PollCharacterLimits = {},
    private readonly contactAliases: Record<string, string[]> = {},
    private readonly groupMetadataSnapshots: Record<string, GroupMetadataSnapshot> = {}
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

  async sendText(chatId: string, text: string, options?: SendTextOptions): Promise<OutboundSendResult> {
    this.sent.push({ chatId, kind: 'text', payload: { text, options } });
    return { messageId: `mock-text-${this.sent.length}` };
  }

  async sendPoll(chatId: string, question: string, options: string[], config?: SendPollConfig): Promise<OutboundSendResult> {
    this.sent.push({ chatId, kind: 'poll', payload: { question, options, config } });
    return { messageId: `mock-poll-${this.sent.length}` };
  }

  async validatePollContent(question: string, options: string[]): Promise<PollContentValidation> {
    return {
      titleFits: fitsCharacterLimit(question, this.pollLimits.titleMaxCharacters),
      optionsFit: options.every((option) => fitsCharacterLimit(option, this.pollLimits.optionMaxCharacters)),
      limits: this.pollLimits
    };
  }

  async getPollVotes(pollWaMsgId: string): Promise<PollVoteUpdate[]> {
    return this.pollVotes.get(pollWaMsgId) ?? [];
  }

  async sendDocument(chatId: string, file: TransportFile): Promise<OutboundSendResult> {
    this.sent.push({ chatId, kind: 'document', payload: { filename: file.filename, mimeType: file.mimeType } });
    return { messageId: `mock-document-${this.sent.length}` };
  }

  async downloadMedia(): Promise<DownloadedMedia | null> {
    return null;
  }

  async getCurrentBotWid(): Promise<string> {
    return this.botWid;
  }

  async getContactAliases(wid: string): Promise<string[]> {
    return unique([wid, ...(this.contactAliases[wid] ?? [])]);
  }

  async getKnownGroups(): Promise<KnownGroup[]> {
    return this.groups;
  }

  async getKnownContacts(): Promise<KnownContact[]> {
    return this.contacts;
  }

  async isKnownContact(wid: string): Promise<boolean> {
    return wid === this.botWid || this.contacts.some((contact) => contact.wid === wid);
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
    return {
      botIsMember: true,
      botIsAdmin: true,
      canSend: true,
      canChangeInfo: true,
      canAddMembers: true,
      canRemoveMembers: true,
      canPromoteDemote: false
    };
  }

  async removeParticipant(chatId: string, participantWid: string): Promise<void> {
    this.sent.push({ chatId, kind: 'removeParticipant', payload: { participantWid } });
  }

  async setGroupMessagesAdminsOnly(chatId: string, enabled: boolean): Promise<void> {
    this.sent.push({ chatId, kind: 'setGroupMessagesAdminsOnly', payload: { enabled } });
  }

  async setGroupInfoAdminsOnly(chatId: string, enabled: boolean): Promise<void> {
    this.sent.push({ chatId, kind: 'setGroupInfoAdminsOnly', payload: { enabled } });
  }

  async revokeGroupInvite(chatId: string): Promise<string | null> {
    this.sent.push({ chatId, kind: 'revokeGroupInvite', payload: {} });
    return 'mock-invite-code';
  }

  async sendScheduledEvent(chatId: string, event: ScheduledEventInput): Promise<OutboundSendResult | null> {
    this.sent.push({ chatId, kind: 'scheduledEvent', payload: event });
    return { messageId: `mock-event-${this.sent.length}` };
  }
}

function fitsCharacterLimit(value: string, maxCharacters: number | undefined): boolean {
  return maxCharacters === undefined || Array.from(value).length <= maxCharacters;
}

function unique(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}
