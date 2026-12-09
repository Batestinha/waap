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
import { applyConfinements } from '../governance/access/accessRestrictionService';
import type { ChatReadConfinementSource } from '../governance/access/chatReadConfinements';
import { hostChatReadConfinements } from '../governance/access/chatReadConfinements';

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
  private readonly confinements: ChatReadConfinementSource;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId),
    identityAddresses?: Pick<IdentityAddressService, 'resolveStableIdentity'>,
    confinements?: ChatReadConfinementSource
  ) {
    this.identityAddresses = identityAddresses ?? new IdentityAddressService(db);
    this.access = new IdentityAccessService(db, whatsAppAccountId, this.runtimeBindingId);
    this.confinements = confinements ?? hostChatReadConfinements(db, whatsAppAccountId, this.runtimeBindingId);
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
            chatProfiles: {
              select: {
                botProfileId: true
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

    await this.applyConfinements(identity.identityId, readable);
    return { kind: 'some', chatIds: [...readable].sort() };
  }

  /**
   * Confinements recorded for the identity (by the decision owner) replace its reach inside their
   * scope trees, including groups the bot has already left.
   */
  private async applyConfinements(identityId: string, readable: Set<string>): Promise<void> {
    const confinements = await this.confinements.confinementsFor([identityId]);
    if (confinements.length === 0) return;
    const scopeIds = [...new Set(confinements.flatMap((confinement) => confinement.scopeIds))];
    const allowedGroupIds = [...new Set(confinements.flatMap((confinement) => confinement.allowedGroupIds))];
    const [links, allowed] = await Promise.all([
      this.db.chatProfile.findMany({
        where: { botProfileId: { in: scopeIds }, group: { runtimeBindingId: this.runtimeBindingId } },
        select: { botProfileId: true, group: { select: { chatId: true } } }
      }),
      allowedGroupIds.length
        ? this.db.groupRegistry.findMany({
          where: { runtimeBindingId: this.runtimeBindingId, id: { in: allowedGroupIds } },
          select: { id: true, chatId: true }
        })
        : Promise.resolve([])
    ]);
    const linked = new Map<string, string[]>();
    for (const link of links) linked.set(link.botProfileId, [...(linked.get(link.botProfileId) ?? []), link.group.chatId]);
    applyConfinements(readable, confinements, linked, new Map(allowed.map((group) => [group.id, group.chatId])));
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
        chatProfiles: {
          select: {
            botProfile: {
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
      for (const link of group.chatProfiles) {
        const existing = scopes.get(link.botProfile.id);
        if (existing) {
          existing.chatIds.push(group.chatId);
          continue;
        }
        scopes.set(link.botProfile.id, {
          scopeId: link.botProfile.id,
          scopeName: link.botProfile.name,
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
  memberships: Array<{ group?: { chatId?: string | null; chatProfiles?: Array<{ botProfileId: string }> | null } | null }>,
  policy: ChatArchiveAccessPolicy
): string[] {
  if (policy.communityMemberAccess !== false) {
    return uniqueStrings(memberships.map((membership) => membership.group?.chatId ?? '').filter(Boolean));
  }
  const scopePolicies = policy.scopePolicies ?? {};
  return uniqueStrings(memberships
    .filter((membership) => (membership.group?.chatProfiles ?? []).some((link) => scopePolicies[link.botProfileId]?.communityMemberAccess === true))
    .map((membership) => membership.group?.chatId ?? '')
    .filter(Boolean));
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}
