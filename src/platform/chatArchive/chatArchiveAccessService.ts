import {
  EnrollmentStatus,
  KnownAccessSourceKind,
  type PrismaClient
} from '@prisma/client';
import { prisma } from '../db/prisma';
import { IdentityAddressService } from '../identity/identityAddressService';
import { IdentityAccessService } from '../governance/authz/accessPlanes';
import { resolveRuntimeBindingId, resolveWhatsAppAccountId } from '../tenancy/accountTenant';
import type { ChatArchiveScopePolicy } from './chatArchiveService';
import { canReadCommunityArchiveGroup } from './chatArchiveGroupAccess';
import { MemberStandingService } from '../governance/standing/memberStandingService';

export type ChatArchiveReadableChatSet =
  | { kind: 'all'; reason: 'bot-admin' }
  | { kind: 'some'; chatIds: string[] };

export interface ChatArchiveReadableScope {
  scopeId: string;
  scopeName: string;
  chatIds: string[];
}

export interface ChatArchiveAccessPolicy {
  communityMemberAccess?: boolean | undefined;
  scopePolicies?: Record<string, ChatArchiveScopePolicy> | undefined;
}

const MANAGED_GROUP_SOURCE_KINDS = [
  KnownAccessSourceKind.MANAGED_GROUP_ADMIN,
  KnownAccessSourceKind.MANAGED_GROUP_MEMBER
];

export class ChatArchiveAccessService {
  private readonly identityAddresses: Pick<IdentityAddressService, 'resolveStableIdentity'>;
  private readonly access: IdentityAccessService;
  private readonly standings: Pick<MemberStandingService, 'activeStandingsForIdentities' | 'scopeTreeIds'>;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId),
    identityAddresses?: Pick<IdentityAddressService, 'resolveStableIdentity'>,
    standings?: Pick<MemberStandingService, 'activeStandingsForIdentities' | 'scopeTreeIds'>
  ) {
    this.identityAddresses = identityAddresses ?? new IdentityAddressService(db);
    this.access = new IdentityAccessService(db, whatsAppAccountId, this.runtimeBindingId);
    this.standings = standings ?? new MemberStandingService(db, whatsAppAccountId, this.runtimeBindingId);
  }

  async readableChatsForActor(
    actorWid: string,
    policy: ChatArchiveAccessPolicy = {}
  ): Promise<ChatArchiveReadableChatSet> {
    const identity = await this.identityAddresses.resolveStableIdentity(actorWid).catch(() => null);
    if (!identity) {
      return { kind: 'some', chatIds: [] };
    }

    if (await this.access.hasPlaneForIdentity({
      identityId: identity.identityId,
      plane: 'bot_admin'
    })) {
      return { kind: 'all', reason: 'bot-admin' };
    }

    const memberships = await this.db.identityAccessRecord.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        identityId: identity.identityId,
        active: true,
        sourceKind: { in: MANAGED_GROUP_SOURCE_KINDS },
        group: {
          is: {
            runtimeBindingId: this.runtimeBindingId
          }
        }
      },
      include: {
        group: {
          include: {
            communityMetadata: true,
            scopes: {
              select: {
                scopeId: true
              }
            }
          }
        }
      },
      orderBy: { id: 'asc' }
    });

    const exactMembershipChatIds = new Set(memberships
      .map((membership) => membership.group?.chatId ?? '')
      .filter(Boolean));
    const now = new Date();
    const readable = new Set(memberships.flatMap((membership) => {
      const group = membership.group;
      if (!group) return [];
      return canReadCommunityArchiveGroup({
        linkedParentChatId: group.communityMetadata?.linkedParentChatId,
        isHidden: group.communityMetadata?.isHidden,
        visibilityObservedAt: group.communityMetadata?.visibilityObservedAt,
        participantsSyncedAt: group.participantsSyncedAt,
        participantSyncStatus: group.participantSyncStatus
      }, true, now) ? [group.chatId] : [];
    }));

    const communityAccessParentChatIds = communityAccessParents(memberships, policy);
    if (communityAccessParentChatIds.length > 0) {
      const communityChildren = await this.db.groupRegistry.findMany({
        where: {
          runtimeBindingId: this.runtimeBindingId,
          enrollmentStatus: { in: [EnrollmentStatus.ENROLLED, EnrollmentStatus.LEFT] },
          communityMetadata: {
            is: {
              linkedParentChatId: { in: communityAccessParentChatIds }
            }
          }
        },
        select: {
          chatId: true,
          participantsSyncedAt: true,
          participantSyncStatus: true,
          communityMetadata: {
            select: { linkedParentChatId: true, isHidden: true, visibilityObservedAt: true }
          }
        }
      });
      for (const child of communityChildren) {
        if (canReadCommunityArchiveGroup({
          linkedParentChatId: child.communityMetadata?.linkedParentChatId,
          isHidden: child.communityMetadata?.isHidden,
          visibilityObservedAt: child.communityMetadata?.visibilityObservedAt,
          participantsSyncedAt: child.participantsSyncedAt,
          participantSyncStatus: child.participantSyncStatus
        }, exactMembershipChatIds.has(child.chatId), now)) readable.add(child.chatId);
      }
    }

    await this.applyStandings(identity.identityId, readable);
    return { kind: 'some', chatIds: [...readable].sort() };
  }

  /**
   * Suspended identities keep the chats they belonged to when the suspension started; expelled
   * identities lose every chat of the scope, including groups the bot has already left.
   */
  private async applyStandings(identityId: string, readable: Set<string>): Promise<void> {
    const standings = await this.standings.activeStandingsForIdentities([identityId]);
    if (standings.length === 0) return;
    const retainedGroupIds = [...new Set(standings
      .filter((standing) => standing.standing === 'suspended')
      .flatMap((standing) => standing.retainedGroupIds))];
    if (retainedGroupIds.length > 0) {
      const retained = await this.db.groupRegistry.findMany({
        where: { runtimeBindingId: this.runtimeBindingId, id: { in: retainedGroupIds } },
        select: { chatId: true }
      });
      retained.forEach((group) => readable.add(group.chatId));
    }
    const expelled = new Set<string>();
    const retained = new Map<string, Set<string>>();
    for (const standing of standings) {
      for (const scope of await this.standings.scopeTreeIds(standing.scopeId)) {
        if (standing.standing === 'expelled') expelled.add(scope);
        else {
          const groups = retained.get(scope) ?? new Set<string>();
          for (const id of standing.retainedGroupIds) groups.add(id);
          retained.set(scope, groups);
        }
      }
    }
    const scopes = [...new Set([...expelled, ...retained.keys()])];
    const covered = await this.db.scopeGroup.findMany({
      where: { scopeId: { in: scopes }, group: { runtimeBindingId: this.runtimeBindingId } },
      select: { scopeId: true, groupId: true, group: { select: { chatId: true } } }
    });
    for (const link of covered) {
      if (expelled.has(link.scopeId) || !retained.get(link.scopeId)?.has(link.groupId)) readable.delete(link.group.chatId);
    }
  }

  async canReadChat(actorWid: string, chatId: string, policy: ChatArchiveAccessPolicy = {}): Promise<boolean> {
    const readable = await this.readableChatsForActor(actorWid, policy);
    return readable.kind === 'all' || readable.chatIds.includes(chatId);
  }

  async readableScopesForActor(
    actorWid: string,
    policy: ChatArchiveAccessPolicy = {}
  ): Promise<ChatArchiveReadableScope[]> {
    const readable = await this.readableChatsForActor(actorWid, policy);
    if (readable.kind === 'some' && readable.chatIds.length === 0) {
      return [];
    }

    const groups = await this.db.groupRegistry.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        ...(readable.kind === 'some' ? { chatId: { in: readable.chatIds } } : {})
      },
      select: {
        chatId: true,
        scopes: {
          select: {
            scope: {
              select: {
                id: true,
                name: true
              }
            }
          }
        }
      },
      orderBy: { chatId: 'asc' }
    });

    const scopes = new Map<string, ChatArchiveReadableScope>();
    for (const group of groups) {
      for (const link of group.scopes) {
        const existing = scopes.get(link.scope.id);
        if (existing) {
          existing.chatIds.push(group.chatId);
          continue;
        }
        scopes.set(link.scope.id, {
          scopeId: link.scope.id,
          scopeName: link.scope.name,
          chatIds: [group.chatId]
        });
      }
    }
    return [...scopes.values()]
      .map((scope) => ({ ...scope, chatIds: uniqueStrings(scope.chatIds).sort() }))
      .sort((left, right) => left.scopeName.localeCompare(right.scopeName) || left.scopeId.localeCompare(right.scopeId));
  }
}

function communityAccessParents(
  memberships: Array<{ group?: { chatId?: string | null; scopes?: Array<{ scopeId: string }> | null } | null }>,
  policy: ChatArchiveAccessPolicy
): string[] {
  if (policy.communityMemberAccess !== false) {
    return uniqueStrings(memberships.map((membership) => membership.group?.chatId ?? '').filter(Boolean));
  }
  const scopePolicies = policy.scopePolicies ?? {};
  return uniqueStrings(memberships
    .filter((membership) => (membership.group?.scopes ?? []).some((scope) => scopePolicies[scope.scopeId]?.communityMemberAccess === true))
    .map((membership) => membership.group?.chatId ?? '')
    .filter(Boolean));
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}
