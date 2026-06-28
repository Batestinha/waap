import { createHash } from 'node:crypto';
import { ChatContext as PrismaChatContext, EnrollmentStatus, Prisma, ScopeKind, type PrismaClient, type Scope } from '@prisma/client';
import { prisma } from '../db/prisma';
import type { ChatContext, NormalizedMessage, TransportAdapter } from '../transport/transportTypes';
import { ensureBotProfile, resolveBotProfileId } from '../tenancy/botProfileTenant';

export type ChatArchiveSearchMode = 'literal' | 'tokens';

export type ChatArchiveSkipReason =
  | 'empty-body'
  | 'private-chat'
  | 'bot-message'
  | 'command-message'
  | 'unmanaged-group'
  | 'unbound-scope';

export interface ChatArchiveScopePolicy {
  includePrivateChats?: boolean | undefined;
  includeBotMessages?: boolean | undefined;
  includeCommands?: boolean | undefined;
}

export interface ChatArchivePolicy {
  archiveAllManagedGroups?: boolean | undefined;
  communityMemberAccess?: boolean | undefined;
  scopeIds?: string[] | undefined;
  scopePolicies?: Record<string, ChatArchiveScopePolicy> | undefined;
  retentionDays?: number | undefined;
}

export interface ChatArchiveMessageOptions {
  chatDisplayName?: string | undefined;
  groupId?: string | undefined;
  expiresAt?: Date | undefined;
  retentionDays?: number | undefined;
  language?: string | undefined;
}

export type ChatArchiveWriteResult =
  | {
      archived: true;
      waMessageId: string;
      searchDocumentId: string;
      chatId: string;
      expiresAt?: Date | undefined;
    }
  | {
      archived: false;
      reason: ChatArchiveSkipReason;
      chatId: string;
    };

export type ChatArchiveEligibleWriteResult =
  | (Extract<ChatArchiveWriteResult, { archived: true }> & {
      groupId?: string | undefined;
      scopeIds: string[];
    })
  | Extract<ChatArchiveWriteResult, { archived: false }>;

export interface ChatArchiveSearchInput {
  query: string;
  mode?: ChatArchiveSearchMode | undefined;
  scopeId?: string | undefined;
  scopeIds?: string[] | undefined;
  chatIds?: string[] | undefined;
  authorWid?: string | undefined;
  mentionedWid?: string | undefined;
  since?: Date | undefined;
  until?: Date | undefined;
  includeExpired?: boolean | undefined;
  limit?: number | undefined;
  now?: Date | undefined;
}

export interface ChatArchiveListMessagesInput {
  chatId?: string | undefined;
  chatIds?: string[] | undefined;
  authorWid?: string | undefined;
  mentionedWid?: string | undefined;
  since?: Date | undefined;
  until?: Date | undefined;
  includeExpired?: boolean | undefined;
  limit?: number | undefined;
  order?: 'asc' | 'desc' | undefined;
  now?: Date | undefined;
}

export interface ChatArchiveChatSummary {
  chatId: string;
  chatDisplayName?: string | null | undefined;
  context: ChatContext;
  groupId?: string | null | undefined;
  groupDisplayName?: string | null | undefined;
  enrollmentStatus?: string | null | undefined;
  communityChatId?: string | null | undefined;
  communityDisplayName?: string | null | undefined;
  archivedMessageCount: number;
  firstMessageAt?: Date | null | undefined;
  lastMessageAt?: Date | null | undefined;
  retired: boolean;
}

export interface ChatArchiveSearchResult {
  searchDocumentId: string;
  waMessageId: string;
  waMsgId: string;
  chatId: string;
  chatDisplayName?: string | null | undefined;
  groupId?: string | null | undefined;
  authorWid?: string | null | undefined;
  authorDisplayName?: string | null | undefined;
  fromMe: boolean;
  timestamp: Date;
  messageType: string;
  bodyText: string;
  mentionedWids: string[];
  quotedMsgId?: string | null | undefined;
  hasMedia: boolean;
}

export interface ChatArchiveRedactResult {
  redacted: boolean;
  waMsgId: string;
}

export interface ChatArchiveReplayOptions {
  since?: Date | undefined;
  until?: Date | undefined;
  limit?: number | undefined;
  fromMe?: boolean | undefined;
}

export interface ChatArchiveReplayResult {
  chatId: string;
  fetched: number;
  considered: number;
  archived: number;
  skipped: number;
  skippedReasons: Partial<Record<ChatArchiveSkipReason, number>>;
  since?: Date | undefined;
  until?: Date | undefined;
}

const DEFAULT_SEARCH_LIMIT = 20;
const MAX_SEARCH_LIMIT = 100;
const DEFAULT_REPLAY_LIMIT = 500;
const MAX_REPLAY_LIMIT = 5_000;
const MAX_MESSAGE_LIST_LIMIT = 25_000;

export class ChatArchiveService {
  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly botProfileId: string = resolveBotProfileId()
  ) {}

  async archiveMessageIfEligible(
    message: NormalizedMessage,
    policy: ChatArchivePolicy = {}
  ): Promise<ChatArchiveEligibleWriteResult> {
    const archiveAllManagedGroups = policy.archiveAllManagedGroups !== false;
    const boundScopeIds = uniqueStrings(policy.scopeIds ?? []);
    if (boundScopeIds.length === 0 && !archiveAllManagedGroups) {
      return skipped(message, 'unbound-scope');
    }

    const bodyText = normalizeBodyText(message.body);
    if (!bodyText) {
      return skipped(message, 'empty-body');
    }

    let groupContext: EligibleGroupContext | null = null;
    let matchedScopeIds: string[] = [];
    if (message.context === 'group') {
      const groupResolution = await this.resolveEligibleGroup(message.chatId, {
        requireManagedGroup: true,
        requireScope: !archiveAllManagedGroups,
        boundScopeIds,
        archiveAllManagedGroups
      });
      if (!groupResolution.eligible) {
        return skipped(message, groupResolution.reason);
      }
      groupContext = groupResolution;
      matchedScopeIds = groupResolution.matchedScopeIds;
    } else {
      if (boundScopeIds.length === 0) {
        return skipped(message, 'unbound-scope');
      }
      matchedScopeIds = await this.privateChatMatchedScopeIds(boundScopeIds);
      if (matchedScopeIds.length === 0) {
        return skipped(message, 'unbound-scope');
      }
      if (!scopePolicyAllows(policy, matchedScopeIds, 'includePrivateChats')) {
        return skipped(message, 'private-chat');
      }
    }

    if (message.fromMe && !scopePolicyAllows(policy, matchedScopeIds, 'includeBotMessages')) {
      return skipped(message, 'bot-message');
    }
    if (!scopePolicyAllows(policy, matchedScopeIds, 'includeCommands') && isCommandBody(message.body)) {
      return skipped(message, 'command-message');
    }

    const result = await this.archiveMessage(message, {
      groupId: groupContext?.groupId,
      retentionDays: policy.retentionDays
    });
    return result.archived
      ? {
          ...result,
          ...(groupContext?.groupId ? { groupId: groupContext.groupId } : {}),
          scopeIds: groupContext?.scopeIds ?? []
        }
      : result;
  }

  async replayChatHistoryIfEligible(
    transport: TransportAdapter,
    chatId: string,
    policy: ChatArchivePolicy = {},
    options: ChatArchiveReplayOptions = {}
  ): Promise<ChatArchiveReplayResult> {
    const messages = await transport.getChatMessages(chatId, {
      limit: normalizeReplayLimit(options.limit),
      ...(options.fromMe !== undefined ? { fromMe: options.fromMe } : {})
    });
    let considered = 0;
    let archived = 0;
    const skippedReasons: Partial<Record<ChatArchiveSkipReason, number>> = {};

    for (const message of messages) {
      if (message.chatId !== chatId) {
        continue;
      }
      if (options.since && message.timestamp < options.since) {
        continue;
      }
      if (options.until && message.timestamp > options.until) {
        continue;
      }
      considered += 1;
      const result = await this.archiveMessageIfEligible(message, policy);
      if (result.archived) {
        archived += 1;
      } else {
        skippedReasons[result.reason] = (skippedReasons[result.reason] ?? 0) + 1;
      }
    }

    return {
      chatId,
      fetched: messages.length,
      considered,
      archived,
      skipped: considered - archived,
      skippedReasons,
      ...(options.since ? { since: options.since } : {}),
      ...(options.until ? { until: options.until } : {})
    };
  }

  async archiveMessage(
    message: NormalizedMessage,
    options: ChatArchiveMessageOptions = {}
  ): Promise<ChatArchiveWriteResult> {
    const bodyText = normalizeBodyText(message.body);
    if (!bodyText) {
      return skipped(message, 'empty-body');
    }

    const expiresAt = options.expiresAt ?? resolveExpiresAt(message.timestamp, options.retentionDays);
    const groupId = options.groupId ?? (await this.resolveGroupId(message.chatId));
    const context = toPrismaChatContext(message.context);
    const mentionedWids = uniqueStrings(message.mentionedWids);

    await ensureBotProfile(this.db, this.botProfileId);
    return this.db.$transaction(async (tx) => {
      await rememberChat(tx, {
        botProfileId: this.botProfileId,
        chatId: message.chatId,
        context,
        timestamp: message.timestamp,
        groupId,
        displayName: options.chatDisplayName
      });

      const waMessage = await tx.waMessage.upsert({
        where: {
          botProfileId_waMsgId: {
            botProfileId: this.botProfileId,
            waMsgId: message.id
          }
        },
        create: {
          botProfileId: this.botProfileId,
          waMsgId: message.id,
          chatId: message.chatId,
          authorWid: message.authorWid,
          fromMe: message.fromMe,
          timestamp: message.timestamp,
          messageType: message.type,
          bodyHash: hashBody(message.body),
          hasMedia: message.hasMedia,
          quotedMsgId: message.quotedMsgId ?? null,
          processedAt: new Date()
        },
        update: {
          chatId: message.chatId,
          authorWid: message.authorWid,
          fromMe: message.fromMe,
          timestamp: message.timestamp,
          messageType: message.type,
          bodyHash: hashBody(message.body),
          hasMedia: message.hasMedia,
          quotedMsgId: message.quotedMsgId ?? null,
          processedAt: new Date()
        },
        select: { id: true }
      });

      const document = await tx.waMessageSearchDocument.upsert({
        where: { waMessageId: waMessage.id },
        create: {
          waMessageId: waMessage.id,
          botProfileId: this.botProfileId,
          chatId: message.chatId,
          authorWid: message.authorWid,
          fromMe: message.fromMe,
          timestamp: message.timestamp,
          messageType: message.type,
          bodyText,
          bodyLength: Array.from(bodyText).length,
          ...(options.language ? { language: options.language } : {}),
          ...(expiresAt ? { expiresAt } : {})
        },
        update: {
          botProfileId: this.botProfileId,
          chatId: message.chatId,
          authorWid: message.authorWid,
          fromMe: message.fromMe,
          timestamp: message.timestamp,
          messageType: message.type,
          bodyText,
          bodyLength: Array.from(bodyText).length,
          language: options.language ?? null,
          expiresAt: expiresAt ?? null,
          redactedAt: null,
          storedAt: new Date()
        },
        select: { id: true }
      });

      await tx.waMessageMention.deleteMany({
        where: { searchDocumentId: document.id }
      });
      if (mentionedWids.length > 0) {
        await tx.waMessageMention.createMany({
          data: mentionedWids.map((mentionedWid) => ({
            searchDocumentId: document.id,
            mentionedWid
          })),
          skipDuplicates: true
        });
      }

      return {
        archived: true,
        waMessageId: waMessage.id,
        searchDocumentId: document.id,
        chatId: message.chatId,
        ...(expiresAt ? { expiresAt } : {})
      };
    });
  }

  async search(input: ChatArchiveSearchInput): Promise<ChatArchiveSearchResult[]> {
    const query = normalizeBodyText(input.query);
    if (!query) {
      return [];
    }

    const chatIdFilter = await this.resolveSearchChatIds(input);
    if (chatIdFilter.kind === 'none') {
      return [];
    }

    const where: Prisma.WaMessageSearchDocumentWhereInput = {
      botProfileId: this.botProfileId,
      redactedAt: null,
      AND: [
        searchPredicate(query, input.mode ?? 'literal'),
        expirationPredicate(input),
        ...(chatIdFilter.kind === 'some' ? [{ chatId: { in: chatIdFilter.chatIds } }] : []),
        ...(input.authorWid ? [{ authorWid: input.authorWid }] : []),
        ...(input.mentionedWid ? [{ mentions: { some: { mentionedWid: input.mentionedWid } } }] : []),
        ...(input.since ? [{ timestamp: { gte: input.since } }] : []),
        ...(input.until ? [{ timestamp: { lt: input.until } }] : [])
      ]
    };

    const rows = await this.db.waMessageSearchDocument.findMany({
      where,
      include: archiveRowInclude(),
      orderBy: {
        timestamp: 'desc'
      },
      take: clampLimit(input.limit)
    });

    return this.withAuthorDisplayNames(rows.map(toSearchResult));
  }

  async listMessages(input: ChatArchiveListMessagesInput = {}): Promise<ChatArchiveSearchResult[]> {
    const chatIdFilter = await this.resolveSearchChatIds({
      query: '*',
      chatIds: [
        ...(input.chatId ? [input.chatId] : []),
        ...(input.chatIds ?? [])
      ]
    });
    if (chatIdFilter.kind === 'none') {
      return [];
    }

    const where: Prisma.WaMessageSearchDocumentWhereInput = {
      botProfileId: this.botProfileId,
      redactedAt: null,
      AND: [
        expirationPredicate(input),
        ...(chatIdFilter.kind === 'some' ? [{ chatId: { in: chatIdFilter.chatIds } }] : []),
        ...(input.authorWid ? [{ authorWid: input.authorWid }] : []),
        ...(input.mentionedWid ? [{ mentions: { some: { mentionedWid: input.mentionedWid } } }] : []),
        ...(input.since ? [{ timestamp: { gte: input.since } }] : []),
        ...(input.until ? [{ timestamp: { lt: input.until } }] : [])
      ]
    };

    const rows = await this.db.waMessageSearchDocument.findMany({
      where,
      include: archiveRowInclude(),
      orderBy: {
        timestamp: input.order ?? 'asc'
      },
      ...(input.limit !== undefined ? { take: clampMessageListLimit(input.limit) } : {})
    });

    return this.withAuthorDisplayNames(rows.map(toSearchResult));
  }

  async listChats(input: {
    chatIds?: string[] | undefined;
    includeExpired?: boolean | undefined;
    now?: Date | undefined;
  } = {}): Promise<ChatArchiveChatSummary[]> {
    const requestedChatIds = uniqueStrings(input.chatIds ?? []);
    const where: Prisma.WaMessageSearchDocumentWhereInput = {
      botProfileId: this.botProfileId,
      redactedAt: null,
      AND: [
        expirationPredicate(input),
        ...(requestedChatIds.length > 0 ? [{ chatId: { in: requestedChatIds } }] : [])
      ]
    };
    const grouped = await this.db.waMessageSearchDocument.groupBy({
      by: ['chatId'],
      where,
      _count: { _all: true },
      _min: { timestamp: true },
      _max: { timestamp: true }
    });
    const counts = new Map(grouped.map((row) => [row.chatId, row]));
    const chatIds = grouped.map((row) => row.chatId);
    if (chatIds.length === 0) {
      return [];
    }
    const chats = await this.db.waChat.findMany({
      where: {
        botProfileId: this.botProfileId,
        chatId: { in: chatIds }
      },
      include: {
        group: {
          include: {
            communityMetadata: true
          }
        }
      }
    });
    const communityChatIds = uniqueStrings(chats
      .map((chat) => chat.group?.communityMetadata?.linkedParentChatId ?? '')
      .filter(Boolean));
    const communities = communityChatIds.length > 0
      ? await this.db.groupRegistry.findMany({
        where: {
          botProfileId: this.botProfileId,
          chatId: { in: communityChatIds }
        },
        select: { chatId: true, displayName: true }
      })
      : [];
    const communitiesByChatId = new Map(communities.map((group) => [group.chatId, group.displayName]));
    return chats.map((chat) => {
      const count = counts.get(chat.chatId);
      const communityChatId = chat.group?.communityMetadata?.linkedParentChatId ?? null;
      return {
        chatId: chat.chatId,
        chatDisplayName: chat.displayName,
        context: (chat.context === PrismaChatContext.GROUP ? 'group' : 'private') as ChatContext,
        groupId: chat.groupId,
        groupDisplayName: chat.group?.displayName ?? null,
        enrollmentStatus: chat.group?.enrollmentStatus ?? null,
        communityChatId,
        communityDisplayName: communityChatId ? communitiesByChatId.get(communityChatId) ?? null : null,
        archivedMessageCount: count?._count._all ?? 0,
        firstMessageAt: count?._min.timestamp ?? null,
        lastMessageAt: count?._max.timestamp ?? null,
        retired: chat.group?.enrollmentStatus === EnrollmentStatus.LEFT
      };
    }).sort((left, right) =>
      (left.communityDisplayName ?? '').localeCompare(right.communityDisplayName ?? '') ||
      (left.chatDisplayName ?? left.groupDisplayName ?? left.chatId).localeCompare(right.chatDisplayName ?? right.groupDisplayName ?? right.chatId) ||
      left.chatId.localeCompare(right.chatId)
    );
  }

  async redactMessageByWaMsgId(waMsgId: string, redactedAt: Date = new Date()): Promise<ChatArchiveRedactResult> {
    const message = await this.db.waMessage.findFirst({
      where: { botProfileId: this.botProfileId, waMsgId },
      select: {
        id: true,
        searchDocument: {
          select: { id: true }
        }
      }
    });
    if (!message?.searchDocument) {
      return { redacted: false, waMsgId };
    }

    await this.db.$transaction([
      this.db.waMessageMention.deleteMany({
        where: { searchDocumentId: message.searchDocument.id }
      }),
      this.db.waMessageSearchDocument.update({
        where: { waMessageId: message.id },
        data: {
          bodyText: '',
          bodyLength: 0,
          redactedAt
        }
      })
    ]);

    return { redacted: true, waMsgId };
  }

  async pruneExpired(now: Date = new Date(), limit: number = 1000): Promise<number> {
    const expired = await this.db.waMessageSearchDocument.findMany({
      where: {
        botProfileId: this.botProfileId,
        expiresAt: {
          lte: now
        }
      },
      select: { id: true },
      take: clampPositiveInt(limit, 1000, 5000)
    });
    if (expired.length === 0) {
      return 0;
    }

    const deleted = await this.db.waMessageSearchDocument.deleteMany({
      where: {
        id: {
          in: expired.map((row) => row.id)
        }
      }
    });
    return deleted.count;
  }

  private async resolveEligibleGroup(
    chatId: string,
    options: {
      requireManagedGroup: boolean;
      requireScope: boolean;
      boundScopeIds: string[];
      archiveAllManagedGroups?: boolean | undefined;
    }
  ): Promise<EligibleGroupResolution> {
    const group = await this.db.groupRegistry.findUnique({
      where: this.groupChatWhere(chatId),
      select: {
        id: true,
        chatId: true,
        enrollmentStatus: true,
        communityMetadata: {
          select: {
            linkedParentChatId: true
          }
        },
        scopes: {
          select: {
            scopeId: true
          }
        }
      }
    });
    if (options.requireManagedGroup && (!group || group.enrollmentStatus !== EnrollmentStatus.ENROLLED)) {
      return { eligible: false, reason: 'unmanaged-group' };
    }
    if (!group) {
      return { eligible: false, reason: 'unbound-scope' };
    }
    const inheritedCommunityScopeId = await this.resolveCommunityInheritanceScopeForGroup(
      group.chatId,
      group.communityMetadata?.linkedParentChatId ?? undefined
    );
    const groupScopeIds = uniqueStrings([
      ...(inheritedCommunityScopeId ? [inheritedCommunityScopeId] : []),
      ...group.scopes.map((scope) => scope.scopeId)
    ]);
    if (options.requireScope && groupScopeIds.length === 0) {
      return { eligible: false, reason: 'unmanaged-group' };
    }
    const directlyMatchedScopeIds = orderedIntersection(groupScopeIds, options.boundScopeIds);
    if (directlyMatchedScopeIds.length > 0) {
      return {
        eligible: true,
        groupId: group.id,
        scopeIds: groupScopeIds,
        matchedScopeIds: directlyMatchedScopeIds
      };
    }
    const effectiveScopeIds = groupScopeIds.length > 0 ? await this.resolveEffectiveScopeIds(groupScopeIds) : [];
    const matchedScopeIds = orderedIntersection(effectiveScopeIds, options.boundScopeIds);
    if (matchedScopeIds.length === 0) {
      if (options.archiveAllManagedGroups) {
        return {
          eligible: true,
          groupId: group.id,
          scopeIds: effectiveScopeIds,
          matchedScopeIds: effectiveScopeIds
        };
      }
      return { eligible: false, reason: 'unbound-scope' };
    }
    return {
      eligible: true,
      groupId: group.id,
      scopeIds: effectiveScopeIds,
      matchedScopeIds
    };
  }

  private async privateChatMatchedScopeIds(boundScopeIds: string[]): Promise<string[]> {
    const globalScopes = await this.db.scope.findMany({
      where: {
        id: { in: boundScopeIds },
        botProfileId: this.botProfileId,
        kind: ScopeKind.GLOBAL
      },
      select: { id: true }
    });
    return orderedIntersection(globalScopes.map((scope) => scope.id), boundScopeIds);
  }

  private async resolveCommunityInheritanceScopeForGroup(
    childChatId: string,
    linkedParentChatId: string | undefined
  ): Promise<string | undefined> {
    if (!linkedParentChatId || linkedParentChatId === childChatId) {
      return undefined;
    }
    const communityGroup = await this.db.groupRegistry.findUnique({
      where: this.groupChatWhere(linkedParentChatId),
      include: {
        communityPolicy: {
          include: {
            communityScope: {
              select: {
                id: true,
                botProfileId: true
              }
            }
          }
        }
      }
    });
    const policy = communityGroup?.communityPolicy;
    const communityScope = policy?.communityScope;
    if (!policy?.enabled || !policy.communityScopeId || !communityScope || communityScope.botProfileId !== this.botProfileId) {
      return undefined;
    }
    return communityScope.id;
  }

  private async resolveEffectiveScopeIds(scopeIds: string[]): Promise<string[]> {
    const effectiveScopeIds: string[] = [];
    for (const scopeId of scopeIds) {
      effectiveScopeIds.push(...(await this.resolveScopeLineage(scopeId)));
    }
    return uniqueStrings(effectiveScopeIds);
  }

  private async resolveScopeLineage(scopeId: string): Promise<string[]> {
    const lineage: string[] = [];
    const visited = new Set<string>();
    let currentScopeId: string | null = scopeId;

    while (currentScopeId) {
      if (visited.has(currentScopeId)) {
        throw new Error(`Scope tree cycle detected at ${currentScopeId}`);
      }
      visited.add(currentScopeId);
      const scope: Pick<Scope, 'id' | 'parentScopeId'> | null = await this.db.scope.findFirst({
        where: { id: currentScopeId, botProfileId: this.botProfileId },
        select: { id: true, parentScopeId: true }
      });
      if (!scope) {
        break;
      }
      lineage.unshift(scope.id);
      currentScopeId = scope.parentScopeId;
    }

    return lineage;
  }

  private async resolveGroupId(chatId: string): Promise<string | undefined> {
    const group = await this.db.groupRegistry.findUnique({
      where: this.groupChatWhere(chatId),
      select: { id: true }
    });
    return group?.id;
  }

  private async resolveSearchChatIds(input: ChatArchiveSearchInput): Promise<SearchChatIdFilter> {
    const requestedChatIds = uniqueStrings(input.chatIds ?? []);
    const scopeIds = uniqueStrings([
      ...(input.scopeId ? [input.scopeId] : []),
      ...(input.scopeIds ?? [])
    ]);
    if (scopeIds.length === 0) {
      return requestedChatIds.length > 0
        ? { kind: 'some', chatIds: requestedChatIds }
        : { kind: 'all' };
    }

    const scopeGroups = await this.db.scopeGroup.findMany({
      where: {
        scopeId: {
          in: scopeIds
        },
        scope: {
          botProfileId: this.botProfileId
        }
      },
      select: {
        group: {
          select: {
            chatId: true
          }
        }
      }
    });
    const scopedChatIds = uniqueStrings(scopeGroups.map((scopeGroup) => scopeGroup.group.chatId));
    const chatIds = requestedChatIds.length > 0
      ? scopedChatIds.filter((chatId) => requestedChatIds.includes(chatId))
      : scopedChatIds;
    return chatIds.length > 0 ? { kind: 'some', chatIds } : { kind: 'none' };
  }

  private groupChatWhere(chatId: string): Prisma.GroupRegistryWhereUniqueInput {
    return {
      botProfileId_chatId: {
        botProfileId: this.botProfileId,
        chatId
      }
    };
  }

  private async withAuthorDisplayNames(results: ChatArchiveSearchResult[]): Promise<ChatArchiveSearchResult[]> {
    const authorWids = uniqueStrings(results.map((result) => result.authorWid ?? ''));
    if (authorWids.length === 0) {
      return results;
    }

    const namesByWid = await this.authorDisplayNames(authorWids);
    if (namesByWid.size === 0) {
      return results;
    }

    return results.map((result) => {
      const displayName = result.authorWid ? namesByWid.get(result.authorWid) : undefined;
      return displayName ? { ...result, authorDisplayName: displayName } : result;
    });
  }

  private async authorDisplayNames(authorWids: string[]): Promise<Map<string, string>> {
    const db = this.db as unknown as {
      waIdentity?: {
        findMany(args: Prisma.WaIdentityFindManyArgs): Promise<Array<{
          wid: string;
          displayName: string | null;
          aliases: Array<{ wid: string }>;
        }>>;
      };
      waContactSnapshot?: {
        findMany(args: Prisma.WaContactSnapshotFindManyArgs): Promise<Array<{
          wid: string;
          displayName: string | null;
        }>>;
      };
    };
    const requested = new Set(authorWids);
    const [identities, contacts] = await Promise.all([
      db.waIdentity?.findMany
        ? db.waIdentity.findMany({
            where: {
              OR: [
                { wid: { in: authorWids } },
                { aliases: { some: { wid: { in: authorWids } } } }
              ]
            },
            select: {
              wid: true,
              displayName: true,
              aliases: { select: { wid: true } }
            }
          }).catch(() => [])
        : Promise.resolve([]),
      db.waContactSnapshot?.findMany
        ? db.waContactSnapshot.findMany({
            where: {
              wid: { in: authorWids },
              active: true
            },
            select: {
              wid: true,
              displayName: true
            }
          }).catch(() => [])
        : Promise.resolve([])
    ]);
    const names = new Map<string, string>();
    for (const contact of contacts) {
      const displayName = cleanDisplayName(contact.displayName);
      if (displayName) {
        names.set(contact.wid, displayName);
      }
    }
    for (const identity of identities) {
      const displayName = cleanDisplayName(identity.displayName);
      if (!displayName) {
        continue;
      }
      if (requested.has(identity.wid)) {
        names.set(identity.wid, displayName);
      }
      for (const alias of identity.aliases) {
        if (requested.has(alias.wid)) {
          names.set(alias.wid, displayName);
        }
      }
    }
    return names;
  }
}

interface EligibleGroupContext {
  eligible: true;
  groupId: string;
  scopeIds: string[];
  matchedScopeIds: string[];
}

type EligibleGroupResolution =
  | EligibleGroupContext
  | {
      eligible: false;
      reason: Extract<ChatArchiveSkipReason, 'unmanaged-group' | 'unbound-scope'>;
    };

type SearchChatIdFilter =
  | { kind: 'all' }
  | { kind: 'some'; chatIds: string[] }
  | { kind: 'none' };

type ArchiveRow = Prisma.WaMessageSearchDocumentGetPayload<{
  include: ReturnType<typeof archiveRowInclude>;
}>;

async function rememberChat(
  tx: Prisma.TransactionClient,
  input: {
    botProfileId: string;
    chatId: string;
    context: PrismaChatContext;
    timestamp: Date;
    groupId?: string | undefined;
    displayName?: string | undefined;
  }
): Promise<void> {
  await tx.waChat.upsert({
    where: {
      botProfileId_chatId: {
        botProfileId: input.botProfileId,
        chatId: input.chatId
      }
    },
    create: {
      botProfileId: input.botProfileId,
      chatId: input.chatId,
      context: input.context,
      firstSeenAt: input.timestamp,
      lastMessageAt: input.timestamp,
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(input.displayName ? { displayName: input.displayName } : {})
    },
    update: {
      context: input.context,
      lastMessageAt: input.timestamp,
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(input.displayName ? { displayName: input.displayName } : {})
    }
  });
}

function searchPredicate(query: string, mode: ChatArchiveSearchMode): Prisma.WaMessageSearchDocumentWhereInput {
  if (mode === 'tokens') {
    const tokens = uniqueStrings(query.split(/\s+/).filter(Boolean));
    return {
      AND: tokens.map((token) => ({
        bodyText: {
          contains: token,
          mode: 'insensitive'
        }
      }))
    };
  }
  return {
    bodyText: {
      contains: query,
      mode: 'insensitive'
    }
  };
}

function archiveRowInclude() {
  return {
    chat: {
      select: {
        displayName: true,
        groupId: true
      }
    },
    message: {
      select: {
        waMsgId: true,
        quotedMsgId: true,
        hasMedia: true
      }
    },
    mentions: {
      select: {
        mentionedWid: true
      },
      orderBy: {
        mentionedWid: 'asc'
      }
    }
  } satisfies Prisma.WaMessageSearchDocumentInclude;
}

function toSearchResult(row: ArchiveRow): ChatArchiveSearchResult {
  return {
    searchDocumentId: row.id,
    waMessageId: row.waMessageId,
    waMsgId: row.message.waMsgId,
    chatId: row.chatId,
    chatDisplayName: row.chat.displayName,
    groupId: row.chat.groupId,
    authorWid: row.authorWid,
    fromMe: row.fromMe,
    timestamp: row.timestamp,
    messageType: row.messageType,
    bodyText: row.bodyText,
    mentionedWids: row.mentions.map((mention) => mention.mentionedWid),
    quotedMsgId: row.message.quotedMsgId,
    hasMedia: row.message.hasMedia
  };
}

function expirationPredicate(input: { includeExpired?: boolean | undefined; now?: Date | undefined }): Prisma.WaMessageSearchDocumentWhereInput {
  if (input.includeExpired) {
    return {};
  }
  return {
    OR: [
      { expiresAt: null },
      {
        expiresAt: {
          gt: input.now ?? new Date()
        }
      }
    ]
  };
}

function normalizeBodyText(value: string): string {
  return value.replace(/\s+/g, ' ').trim();
}

function cleanDisplayName(value: unknown): string | undefined {
  if (typeof value !== 'string') {
    return undefined;
  }
  const trimmed = value.trim();
  return trimmed.length > 0 ? trimmed.replace(/"/g, "'") : undefined;
}

function isCommandBody(value: string): boolean {
  return value.trim().startsWith('/');
}

function resolveExpiresAt(timestamp: Date, retentionDays: number | undefined): Date | undefined {
  if (!Number.isInteger(retentionDays) || retentionDays === undefined || retentionDays <= 0) {
    return undefined;
  }
  const expiresAt = new Date(timestamp);
  expiresAt.setUTCDate(expiresAt.getUTCDate() + retentionDays);
  return expiresAt;
}

function toPrismaChatContext(context: ChatContext): PrismaChatContext {
  return context === 'group' ? PrismaChatContext.GROUP : PrismaChatContext.PRIVATE;
}

function clampLimit(limit: number | undefined): number {
  return clampPositiveInt(limit, DEFAULT_SEARCH_LIMIT, MAX_SEARCH_LIMIT);
}

function clampMessageListLimit(limit: number | undefined): number {
  return clampPositiveInt(limit, MAX_MESSAGE_LIST_LIMIT, MAX_MESSAGE_LIST_LIMIT);
}

function normalizeReplayLimit(limit: number | undefined): number {
  return clampPositiveInt(limit, DEFAULT_REPLAY_LIMIT, MAX_REPLAY_LIMIT);
}

function clampPositiveInt(value: number | undefined, fallback: number, max: number): number {
  return Number.isInteger(value) && value !== undefined && value > 0
    ? Math.min(value, max)
    : fallback;
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function orderedIntersection(values: string[], selectedValues: string[]): string[] {
  const selected = new Set(selectedValues);
  return uniqueStrings(values.filter((value) => selected.has(value)));
}

function scopePolicyAllows(
  policy: ChatArchivePolicy,
  scopeIds: string[],
  key: keyof ChatArchiveScopePolicy
): boolean {
  const scopePolicies = policy.scopePolicies ?? {};
  return scopeIds.some((scopeId) => scopePolicies[scopeId]?.[key] === true);
}

function hashBody(body: string): string {
  return createHash('sha256').update(body).digest('hex');
}

function skipped(
  message: NormalizedMessage,
  reason: ChatArchiveSkipReason
): Extract<ChatArchiveWriteResult, { archived: false }> {
  return {
    archived: false,
    reason,
    chatId: message.chatId
  };
}
