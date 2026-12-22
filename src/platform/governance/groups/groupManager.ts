import { crewChildCandidate, decideCrewChild, type ChildCoverageRequest } from './crewChildCoverage';
import { projectUnit, serving } from '../units/authority';
import { CREWS_SETTING_KEY } from '../crews/crewRegistry';
import { setTimeout as wait } from 'node:timers/promises';
import { discoverCrewChats } from '../crews/profileRules';
import { joinCommunityUnit, leaveCommunityUnit, ownGroupUnitId } from '../units/unitMembership';
import { usableProfileWhere } from '../units/sharedProfiles';
import { GROUP_DISMANTLED_ACTION } from '../units/chatDepartures';
import { EnrollmentStatus, ManagementMode, Prisma, BotProfileKind, type PrismaClient } from '@prisma/client';
import { prisma } from '../../db/prisma';
import type { CommunityLinkedGroup, GroupCapabilities, GroupMetadataSnapshot, GroupParticipant, KnownGroup, TransportAdapter } from '../../transport/transportTypes';
import { findTransportRateLimitError, isTransportGroupNotFoundError } from '../../transport/transportErrors';
import { IdentityAccessService } from '../authz/accessPlanes';
import { IdentityAddressService } from '../../identity/identityAddressService';
import type { AuditLogger } from '../../audit/auditLog';
import { PrismaAuditLogger } from '../../audit/auditLog';
import { logger } from '../../logging/logger';
import { ensureRuntimeBinding, ensureWhatsAppAccount, resolveRuntimeBindingId, resolveWhatsAppAccountId } from '../../tenancy/accountTenant';
import {
  isCoverageFrozen,
  providerOutcomeAsDecision,
  type TopologyCoverageDecision,
  type TopologyCoverageProvider,
  type TopologyCoverageRoot,
  type TopologyCoverageTrigger
} from './topologyCoverage';

export const GROUP_ENROLLMENT_STATUSES = Object.values(EnrollmentStatus);

const groupInspectionInclude = Prisma.validator<Prisma.GroupRegistryInclude>()({
  chatProfiles: {
    include: {
      inheritedFromCommunityGroup: {
        select: {
          chatId: true,
          displayName: true
        }
      },
      botProfile: {
        include: {
          parent: {
            select: {
              id: true,
              name: true
            }
          }
        }
      }
    }
  },
  communityMetadata: true,
  topologyCoverageGrants: {
    orderBy: { updatedAt: 'desc' },
    take: 1,
    select: { enabled: true, createdAt: true, updatedAt: true }
  }
});

const groupCommunityMetadataSelect = Prisma.validator<Prisma.GroupCommunityMetadataSelect>()({
  linkedParentChatId: true,
  isCommunity: true,
  isCommunityAnnounce: true,
  isHidden: true,
  visibilityObservedAt: true,
  metadataSource: true,
  observedAt: true
});

type GroupCommunityMetadataRecord = Prisma.GroupCommunityMetadataGetPayload<{
  select: typeof groupCommunityMetadataSelect;
}>;

const groupCommunityMetadataUpsertSelect = Prisma.validator<Prisma.GroupRegistrySelect>()({
  id: true,
  communityMetadata: {
    select: groupCommunityMetadataSelect
  }
});

type GroupInspectionRecord = Prisma.GroupRegistryGetPayload<{ include: typeof groupInspectionInclude }>;

export type GroupListResult =
  | { ok: true; groups: GroupInspectionSummary[] }
  | { ok: false; filter: string; statuses: string[] };

export interface GroupScopeSummary {
  id: string;
  name: string;
  kind: BotProfileKind;
  /** People in any of its groups count as its members (replaces the retired community kind as the marker). */
  memberCollection: boolean;
  parentProfileId?: string | undefined;
  parentName?: string | undefined;
  directlyAttached: boolean;
  inheritedFromCommunityChatId?: string | undefined;
  inheritedFromCommunityName?: string | undefined;
  /** The plugin that requested a derived link, when a plugin owns coverage. */
  derivedByPluginId?: string | undefined;
}

export interface GroupCapabilitySummary {
  botIsMember: boolean;
  botIsAdmin: boolean;
  botIsSuperAdmin: boolean;
  checkedAt: Date;
}

export interface GroupCommunityMetadataSummary {
  linkedParentChatId?: string | undefined;
  isCommunity?: boolean | undefined;
  isCommunityAnnounce?: boolean | undefined;
  isHidden?: boolean | undefined;
  visibilityObservedAt?: Date | undefined;
  metadataSource: string;
  observedAt: Date;
}

export interface CommunityInheritancePolicySummary {
  communityChatId: string;
  communityName: string;
  enabled: boolean;
  inheritedScopes: Array<Pick<GroupScopeSummary, 'id' | 'name' | 'kind'>>;
  createdAt?: Date | undefined;
  updatedAt?: Date | undefined;
}

export interface GroupInspectionSummary {
  id: string;
  chatId: string;
  displayName: string;
  enrollmentStatus: EnrollmentStatus;
  managementMode: ManagementMode;
  whatsAppDeparture?: 'LEFT' | 'REMOVED' | 'UNKNOWN' | undefined;
  membershipObservedAt?: Date | undefined;
  participantsSyncedAt?: Date | undefined;
  participantSyncStatus?: string | undefined;
  participantSyncError?: string | undefined;
  scopes: GroupScopeSummary[];
  createdAt: Date;
  updatedAt: Date;
  communityMetadata?: GroupCommunityMetadataSummary | undefined;
  coveragePolicy?: {
    enabled: boolean;
    createdAt?: Date | undefined;
    updatedAt?: Date | undefined;
  } | undefined;
  latestCapability?: GroupCapabilitySummary | undefined;
}

export interface GroupCommunityTreeNode {
  community: GroupInspectionSummary;
  announcementGroups: GroupInspectionSummary[];
  childGroups: GroupInspectionSummary[];
}

export interface LinkedCommunityChildRegistrationInput {
  childChatId: string;
  parentCommunityChatId: string;
  displayName?: string | undefined;
  unitId?: string | undefined;
  enroll?: boolean | undefined;
  metadataSource?: string | undefined;
  transport?: TransportAdapter | undefined;
}

export interface GroupCapabilityRefreshResult {
  groupCount: number;
  snapshotCount: number;
  failures: Array<{ chatId: string; message: string }>;
}

export type GroupCommunityTreeResult =
  | {
      ok: true;
      groups: GroupInspectionSummary[];
      communities: GroupCommunityTreeNode[];
      standaloneGroups: GroupInspectionSummary[];
      orphanChildGroups: GroupInspectionSummary[];
    }
  | { ok: false; filter: string; statuses: string[] };

export interface GroupListOptions {
  includeInactive?: boolean | undefined;
}

export type GroupStateMutationResult =
  | { kind: 'not-found'; chatId: string }
  | {
      kind: 'noop';
      reason: 'already-active' | 'already-ignored' | 'not-ignored';
      previousStatus: EnrollmentStatus;
      group: GroupInspectionSummary;
    }
  | {
      kind: 'rejected';
      reason: 'ignored-requires-unignore' | 'left-requires-restore';
      previousStatus: EnrollmentStatus;
      group: GroupInspectionSummary;
    }
  | {
      kind: 'updated';
      previousStatus: EnrollmentStatus;
      group: GroupInspectionSummary;
    };

export type CommunityInheritancePolicyResult =
  | { kind: 'not-found'; chatId: string }
  | { kind: 'ok'; policy: CommunityInheritancePolicySummary };

export type CommunityInheritancePolicyMutationResult =
  | { kind: 'not-found'; chatId: string }
  | { kind: 'updated'; policy: CommunityInheritancePolicySummary };

export interface GroupUnitCoveredEvent {
  unitId: string;
  groupId: string;
  groupWid: string;
  groupDisplayName?: string | undefined;
  managementMode: ManagementMode;
  source: 'community-inheritance';
  /** The plugin that requested the derived link; absent on links made before plugins decided coverage. */
  derivedByPluginId?: string | undefined;
  communityGroupWid: string;
  linkedParentChatId: string;
  previousEnrollmentStatus: EnrollmentStatus;
  newEnrollmentStatus: EnrollmentStatus;
  previousManagementMode: ManagementMode;
  newManagementMode: ManagementMode;
}

export interface GroupManagerOptions {
  requestChildCoverage?: (binding: string, request: ChildCoverageRequest) => Promise<void>;
  onGroupUnitCovered?: ((event: GroupUnitCoveredEvent) => Promise<void> | void) | undefined;
  /**
   * Present only where plugins are loaded (the account runtime). Elsewhere a
   * plugin-owned root change is queued for the runtime.
   */
  topologyCoverage?: TopologyCoverageProvider | undefined;
}

function derivedRootInclude(whatsAppAccountId: string) {
  return {
    // Any grant, enabled or not: a disabled one still withdraws derived links.
    topologyCoverageGrants: { select: { id: true }, take: 1 },
    chatProfiles: {
      where: { directlyAttached: true, botProfile: { whatsAppAccountId } },
      include: {
        botProfile: {
          select: {
            id: true,
            name: true,
            kind: true,
            memberCollection: true
          }
        }
      }
    }
  } satisfies Prisma.GroupRegistryInclude;
}

export class GroupManager {
  private readonly identityAddresses: IdentityAddressService;
  private readonly access: IdentityAccessService;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly audit: AuditLogger = new PrismaAuditLogger(db),
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId),
    private readonly options: GroupManagerOptions = {}
  ) {
    this.identityAddresses = new IdentityAddressService(db);
    this.access = new IdentityAccessService(db, whatsAppAccountId, this.runtimeBindingId);
  }

  async setGroupSubject(chatId: string, subject: string, transport: TransportAdapter): Promise<void> {
    const normalizedChatId = chatId.trim();
    const displayName = subject.trim();
    if (!normalizedChatId || !displayName) {
      throw new Error('Group chat ID and subject are required.');
    }

    await transport.setGroupSubject(normalizedChatId, displayName);
    await this.db.$transaction(async (tx) => {
      await Promise.all([
        tx.groupRegistry.updateMany({
          where: { runtimeBindingId: this.runtimeBindingId, chatId: normalizedChatId },
          data: { displayName }
        }),
        tx.waChat.updateMany({
          where: { runtimeBindingId: this.runtimeBindingId, chatId: normalizedChatId },
          data: { displayName }
        }),
        tx.waChatArchiveUnitLink.updateMany({
          where: {
            whatsAppAccountId: this.whatsAppAccountId,
            runtimeBindingId: this.runtimeBindingId,
            chatId: normalizedChatId,
            validUntil: null
          },
          data: { displayName }
        })
      ]);
    });
  }

  async listGroups(filterInput?: string | undefined, options: GroupListOptions = { includeInactive: true }): Promise<GroupListResult> {
    const filter = await this.resolveListFilter(filterInput);
    if (!filter.ok) {
      return filter;
    }

    const where: Prisma.GroupRegistryWhereInput = filter.filter?.kind === 'status'
        ? { runtimeBindingId: this.runtimeBindingId, enrollmentStatus: filter.filter.status }
        : filter.filter?.kind === 'unit'
          ? { runtimeBindingId: this.runtimeBindingId, chatProfiles: { some: { botProfileId: filter.filter.unitId } } }
          : { runtimeBindingId: this.runtimeBindingId };
    if (options.includeInactive !== true && filter.filter?.kind !== 'status') {
      where.enrollmentStatus = { not: EnrollmentStatus.LEFT };
    }
    const groups = await this.db.groupRegistry.findMany({
      where,
      include: groupInspectionInclude
    });
    const suppressedChatIds = await this.suppressedDiscoveryChatIds(groups.map((group) => group.chatId));
    const visibleGroups = groups.filter((group) => !suppressedChatIds.has(group.chatId));
    const summaries: GroupInspectionSummary[] = [];
    // Bound concurrent point lookups so listing many groups cannot flood Prisma.
    for (let offset = 0; offset < visibleGroups.length; offset += 8) {
      summaries.push(...await Promise.all(visibleGroups.slice(offset, offset + 8).map((group) => this.toGroupInspectionSummary(group))));
    }
    return {
      ok: true,
      groups: summaries.sort(compareGroups)
    };
  }

  async communityTree(filterInput?: string | undefined, options: GroupListOptions = {}): Promise<GroupCommunityTreeResult> {
    const listed = await this.listGroups(filterInput, { includeInactive: options.includeInactive === true });
    if (!listed.ok) {
      return listed;
    }
    const groups = listed.groups;
    const byChatId = new Map(groups.map((group) => [group.chatId, group]));
    const childrenByParent = new Map<string, GroupInspectionSummary[]>();
    for (const group of groups) {
      const parentChatId = group.communityMetadata?.linkedParentChatId;
      if (!parentChatId || parentChatId === group.chatId) {
        continue;
      }
      const children = childrenByParent.get(parentChatId) ?? [];
      children.push(group);
      childrenByParent.set(parentChatId, children);
    }

    const communityChatIds = new Set<string>();
    for (const group of groups) {
      if (group.communityMetadata?.isCommunity || childrenByParent.has(group.chatId)) {
        communityChatIds.add(group.chatId);
      }
    }

    const communities = [...communityChatIds]
      .map((chatId) => byChatId.get(chatId))
      .filter((group): group is GroupInspectionSummary => Boolean(group))
      .map((community) => {
        const children = [...(childrenByParent.get(community.chatId) ?? [])].sort(compareGroups);
        return {
          community,
          announcementGroups: children.filter((group) => group.communityMetadata?.isCommunityAnnounce).sort(compareGroups),
          childGroups: children.filter((group) => !group.communityMetadata?.isCommunityAnnounce).sort(compareGroups)
        };
      })
      .sort((left, right) => compareGroups(left.community, right.community));

    const communityChildChatIds = new Set(
      communities.flatMap((node) => [...node.announcementGroups, ...node.childGroups].map((group) => group.chatId))
    );
    const orphanChildGroups = groups
      .filter((group) => {
        const parentChatId = group.communityMetadata?.linkedParentChatId;
        if (parentChatId && parentChatId !== group.chatId) {
          return !byChatId.has(parentChatId);
        }
        return group.communityMetadata?.isCommunityAnnounce === true && group.communityMetadata?.isCommunity !== true;
      })
      .sort(compareGroups);
    const orphanChildChatIds = new Set(orphanChildGroups.map((group) => group.chatId));
    const standaloneGroups = groups
      .filter((group) => (
        !communityChatIds.has(group.chatId) &&
        !communityChildChatIds.has(group.chatId) &&
        !orphanChildChatIds.has(group.chatId)
      ))
      .sort(compareGroups);

    return {
      ok: true,
      groups,
      communities,
      standaloneGroups,
      orphanChildGroups
    };
  }

  async getGroupStatus(chatId: string): Promise<GroupInspectionSummary | null> {
    if (await this.isDiscoverySuppressed(chatId)) {
      return null;
    }
    const group = await this.db.groupRegistry.findUnique({
      where: this.groupChatWhere(chatId),
      include: groupInspectionInclude
    });
    return group ? this.toGroupInspectionSummary(group) : null;
  }

  async listIgnoredGroups(): Promise<GroupInspectionSummary[]> {
    const result = await this.listGroups(EnrollmentStatus.IGNORED);
    return result.ok ? result.groups : [];
  }

  async restoreGroup(chatId: string, actorWid: string): Promise<GroupStateMutationResult> {
    const group = await this.db.groupRegistry.findUnique({
      where: this.groupChatWhere(chatId),
      include: groupInspectionInclude
    });
    if (!group) {
      return { kind: 'not-found', chatId };
    }
    const summary = await this.toGroupInspectionSummary(group);
    if (group.enrollmentStatus === EnrollmentStatus.DISCOVERED || group.enrollmentStatus === EnrollmentStatus.ENROLLED) {
      return {
        kind: 'noop',
        reason: 'already-active',
        previousStatus: group.enrollmentStatus,
        group: summary
      };
    }
    if (group.enrollmentStatus === EnrollmentStatus.IGNORED) {
      return {
        kind: 'rejected',
        reason: 'ignored-requires-unignore',
        previousStatus: group.enrollmentStatus,
        group: summary
      };
    }

    await this.clearDiscoverySuppression(chatId);
    return this.updateGroupState({
      actorWid,
      groupId: group.id,
      previousStatus: group.enrollmentStatus,
      data: {
        enrollmentStatus: EnrollmentStatus.DISCOVERED,
        managementMode: ManagementMode.OBSERVE
      },
      auditAction: 'group.restored'
    });
  }

  async ignoreGroup(chatId: string, actorWid: string): Promise<GroupStateMutationResult> {
    const group = await this.db.groupRegistry.findUnique({
      where: this.groupChatWhere(chatId),
      include: groupInspectionInclude
    });
    if (!group) {
      return { kind: 'not-found', chatId };
    }
    const summary = await this.toGroupInspectionSummary(group);
    if (group.enrollmentStatus === EnrollmentStatus.IGNORED) {
      return {
        kind: 'noop',
        reason: 'already-ignored',
        previousStatus: group.enrollmentStatus,
        group: summary
      };
    }
    if (group.enrollmentStatus === EnrollmentStatus.LEFT) {
      return {
        kind: 'rejected',
        reason: 'left-requires-restore',
        previousStatus: group.enrollmentStatus,
        group: summary
      };
    }

    return this.updateGroupState({
      actorWid,
      groupId: group.id,
      previousStatus: group.enrollmentStatus,
      data: {
        enrollmentStatus: EnrollmentStatus.IGNORED,
        managementMode: ManagementMode.OBSERVE
      },
      auditAction: 'group.ignored'
    });
  }

  async unignoreGroup(chatId: string, actorWid: string): Promise<GroupStateMutationResult> {
    const group = await this.db.groupRegistry.findUnique({
      where: this.groupChatWhere(chatId),
      include: groupInspectionInclude
    });
    if (!group) {
      return { kind: 'not-found', chatId };
    }
    const summary = await this.toGroupInspectionSummary(group);
    if (group.enrollmentStatus !== EnrollmentStatus.IGNORED) {
      return {
        kind: 'noop',
        reason: 'not-ignored',
        previousStatus: group.enrollmentStatus,
        group: summary
      };
    }

    return this.updateGroupState({
      actorWid,
      groupId: group.id,
      previousStatus: group.enrollmentStatus,
      data: {
        enrollmentStatus: EnrollmentStatus.DISCOVERED,
        managementMode: ManagementMode.OBSERVE
      },
      auditAction: 'group.unignored'
    });
  }

  async getCommunityInheritancePolicy(chatId: string): Promise<CommunityInheritancePolicyResult> {
    const group = await this.db.groupRegistry.findUnique({
      where: this.groupChatWhere(chatId),
      include: {
        chatProfiles: {
          where: {
            directlyAttached: true,
            botProfile: {
              whatsAppAccountId: this.whatsAppAccountId,
              memberCollection: true
            }
          },
          include: {
            botProfile: {
              select: {
                id: true,
                name: true,
                kind: true
              }
            }
          }
        }
      }
    });
    if (!group) {
      return { kind: 'not-found', chatId };
    }
    const view = await this.pluginCoveragePolicyView(group);
    return {
      kind: 'ok',
      policy: toCommunityInheritancePolicySummary(group, { enabled: view.enabled, ...(view.updatedAt ? { updatedAt: view.updatedAt } : {}) })
    };
  }

  private async pluginCoveragePolicyView(group: { id: string; chatId: string; displayName: string | null }) {
    if (this.options.topologyCoverage) {
      return this.options.topologyCoverage.readPolicy(group);
    }
    // Outside the runtime the host grant is the visible state; the runtime keeps
    // the grant and the plugin policy in step.
    const grant = await this.db.topologyCoverageGrant.findFirst({
      where: { rootGroupId: group.id, runtimeBindingId: this.runtimeBindingId },
      orderBy: { updatedAt: 'desc' }
    });
    return {
      enabled: Boolean(grant?.enabled),
      authorized: Boolean(grant?.enabled),
      ...(grant ? { pluginId: grant.pluginId, updatedAt: grant.updatedAt } : {})
    };
  }

  async setCommunityInheritanceEnabled(
    chatId: string,
    enabled: boolean,
    actorWid: string,
    transport?: TransportAdapter | undefined
  ): Promise<CommunityInheritancePolicyMutationResult> {
    const group = await this.db.groupRegistry.findUnique({ where: this.groupChatWhere(chatId) });
    if (!group) {
      return { kind: 'not-found', chatId };
    }

    return this.setPluginCoveragePolicy(group, enabled, actorWid, transport);
  }

  private async setPluginCoveragePolicy(
    group: { id: string; chatId: string; displayName: string },
    enabled: boolean,
    actorWid: string,
    transport?: TransportAdapter | undefined
  ): Promise<CommunityInheritancePolicyMutationResult> {
    const provider = this.options.topologyCoverage;
    if (!provider) {
      throw new Error('The account runtime must apply this change because a plugin decides community inheritance.');
    }
    const actor = await this.identityAddresses.ensureIdentity(actorWid);
    const view = await provider.changePolicy({ root: group, enabled, actorIdentityId: actor.id });
    await this.auditCommunityPolicyMutation(actorWid, group.id, 'group.community.inheritance.set', {
      chatId: group.chatId,
      enabled: view.enabled,
      owner: 'plugin',
      ...(view.pluginId ? { pluginId: view.pluginId } : {})
    });
    if (view.enabled) {
      await this.autoEnrollKnownCommunityChildren(group, transport);
    } else {
      if (this.db.unitAuthority) await this.reconcileTopologyCoverageRoot(group.chatId);
      await this.removeInheritedCommunityScopes(group.id);
    }
    const inheritedScopes = await this.directCommunityScopes(group.id);
    return {
      kind: 'updated',
      policy: toCommunityInheritancePolicySummary(
        group,
        { enabled: view.enabled, ...(view.updatedAt ? { updatedAt: view.updatedAt } : {}) },
        inheritedScopes
      )
    };
  }

  async discover(transport: TransportAdapter): Promise<KnownGroup[]> {
    await ensureRuntimeBinding(this.db, this.runtimeBindingId, undefined, this.whatsAppAccountId);
    const groups = (await transport.getKnownGroups()).filter((group) => isGroupChatId(group.chatId));
    const suppressedChatIds = await this.suppressedDiscoveryChatIds(groups.map((group) => group.chatId));
    const discoverableGroups = groups.filter((group) => !suppressedChatIds.has(group.chatId));
    // Reconcile newly discovered groups against persistent crew assignments.
    const known = new Set((await this.db.groupRegistry.findMany({
      where: { runtimeBindingId: this.runtimeBindingId, chatId: { in: discoverableGroups.map((group) => group.chatId) } },
      select: { chatId: true }
    })).map((group) => group.chatId));
    for (const group of discoverableGroups) {
      const record = await this.db.groupRegistry.upsert({
        where: this.groupChatWhere(group.chatId),
        create: {
          runtimeBindingId: this.runtimeBindingId,
          chatId: group.chatId,
          displayName: group.displayName,
          enrollmentStatus: EnrollmentStatus.DISCOVERED
        },
        update: {
          displayName: group.displayName
        },
        select: { id: true }
      });
      await this.syncGroupCommunityMetadataByGroupId(record.id, group.chatId, transport);
    }
    if (known) await this.applyCrewRulesToDiscoveredChats(discoverableGroups.map((group) => group.chatId).filter((chatId) => !known.has(chatId)));
    const linkedChildren = await this.discoverKnownCommunityChildren(transport);
    const repairedAnnouncementGroups = await this.repairOrphanCommunityAnnouncements(transport);
    return uniqueKnownGroups([...discoverableGroups, ...linkedChildren, ...repairedAnnouncementGroups]);
  }

  async registerCommunityAnnouncementGroup(
    parentCommunityChatId: string,
    announcementGroupChatId: string,
    displayName?: string | undefined
  ): Promise<GroupCommunityMetadataSummary | null> {
    if (!parentCommunityChatId || !announcementGroupChatId || parentCommunityChatId === announcementGroupChatId) {
      return null;
    }
    if (await this.isDiscoverySuppressed(announcementGroupChatId)) {
      return null;
    }
    await ensureRuntimeBinding(this.db, this.runtimeBindingId, undefined, this.whatsAppAccountId);
    const normalizedDisplayName = cleanGroupDisplayName(announcementGroupChatId, displayName) ?? announcementGroupChatId;
    const group = await this.db.groupRegistry.upsert({
      where: this.groupChatWhere(announcementGroupChatId),
      create: {
        runtimeBindingId: this.runtimeBindingId,
        chatId: announcementGroupChatId,
        displayName: normalizedDisplayName,
        enrollmentStatus: EnrollmentStatus.DISCOVERED
      },
      update: isPlaceholderGroupDisplayName(normalizedDisplayName, announcementGroupChatId)
        ? {}
        : { displayName: normalizedDisplayName },
      select: groupCommunityMetadataUpsertSelect
    });
    const metadata = await this.db.groupCommunityMetadata.upsert({
      where: { groupId: group.id },
      create: linkedCommunityAnnouncementMetadataData(group.id, parentCommunityChatId, announcementGroupChatId, displayName, 'transport.communityCreate'),
      update: linkedCommunityAnnouncementMetadataData(group.id, parentCommunityChatId, announcementGroupChatId, displayName, 'transport.communityCreate'),
      select: groupCommunityMetadataSelect
    });
    await this.autoEnrollInheritedCommunityGroup(group.id, announcementGroupChatId, metadata, 'child-registered');
    return toGroupCommunityMetadataSummary(metadata);
  }

  async ensureCommunityInheritanceForGroup(
    chatId: string,
    transport: TransportAdapter,
    displayName?: string | undefined
  ): Promise<GroupCommunityMetadataSummary | null> {
    const existing = await this.db.groupRegistry.findUnique({
      where: this.groupChatWhere(chatId),
      include: {
        chatProfiles: {
          take: 1,
          select: { id: true }
        },
        communityMetadata: {
          select: groupCommunityMetadataSelect
        }
      }
    });
    if (existing?.enrollmentStatus === EnrollmentStatus.ENROLLED && existing.chatProfiles.length > 0) {
      return existing.communityMetadata
        ? toGroupCommunityMetadataSummary(existing.communityMetadata as GroupCommunityMetadataRecord)
        : null;
    }
    return this.syncGroupCommunityMetadata(chatId, transport, displayName, 'event');
  }

  async registerManagedGroup(chatId: string, actorWid: string, displayName?: string | undefined): Promise<GroupInspectionSummary> {
    await ensureRuntimeBinding(this.db, this.runtimeBindingId, undefined, this.whatsAppAccountId);
    await this.clearDiscoverySuppression(chatId);
    const actor = await this.identityAddresses.ensureIdentity(actorWid);
    const existing = await this.db.groupRegistry.findUnique({
      where: this.groupChatWhere(chatId),
      select: { displayName: true }
    });
    const effectiveDisplayName = displayName?.trim() || existing?.displayName || chatId;
    const group = await this.db.groupRegistry.upsert({
      where: this.groupChatWhere(chatId),
      create: {
        runtimeBindingId: this.runtimeBindingId,
        chatId,
        displayName: effectiveDisplayName,
        enrollmentStatus: EnrollmentStatus.ENROLLED
      },
      update: {
        displayName: effectiveDisplayName,
        enrollmentStatus: EnrollmentStatus.ENROLLED
      },
      include: groupInspectionInclude
    });
    await this.audit.record({
      actorIdentityId: actor.id,
      groupId: group.id,
      action: 'group.registered',
      targetJson: { chatId, displayName: effectiveDisplayName }
    });
    return this.toGroupInspectionSummary(group);
  }

  async syncGroupCommunityMetadata(
    chatId: string,
    transport: TransportAdapter,
    displayName?: string | undefined,
    trigger: TopologyCoverageTrigger = 'discovery'
  ): Promise<GroupCommunityMetadataSummary | null> {
    if (await this.isDiscoverySuppressed(chatId)) {
      return null;
    }
    await ensureRuntimeBinding(this.db, this.runtimeBindingId, undefined, this.whatsAppAccountId);
    const requestedDisplayName = displayName?.trim();
    const group = await this.db.groupRegistry.upsert({
      where: this.groupChatWhere(chatId),
      create: {
        runtimeBindingId: this.runtimeBindingId,
        chatId,
        displayName: requestedDisplayName || chatId,
        enrollmentStatus: EnrollmentStatus.DISCOVERED
      },
      update: requestedDisplayName ? { displayName: requestedDisplayName } : {},
      select: groupCommunityMetadataUpsertSelect
    });
    return this.syncGroupCommunityMetadataByGroupId(group.id, chatId, transport, trigger);
  }

  async registerLinkedCommunityChild(input: LinkedCommunityChildRegistrationInput): Promise<GroupInspectionSummary> {
    const childChatId = input.childChatId.trim();
    const parentCommunityChatId = input.parentCommunityChatId.trim();
    if (!childChatId) {
      throw new Error('Child group chat ID is required.');
    }
    if (!parentCommunityChatId) {
      throw new Error('Parent community chat ID is required.');
    }
    if (childChatId === parentCommunityChatId) {
      throw new Error('Child group chat ID cannot match parent community chat ID.');
    }

    await ensureRuntimeBinding(this.db, this.runtimeBindingId, undefined, this.whatsAppAccountId);
    await this.clearDiscoverySuppression(childChatId);
    if (input.transport) {
      await this.ensureParentCommunityGroup(parentCommunityChatId, childChatId, input.transport);
    }

    const displayName = cleanGroupDisplayName(childChatId, input.displayName) ?? childChatId;
    const enrollGroup = input.enroll === true || Boolean(input.unitId);
    const group = await this.db.groupRegistry.upsert({
      where: this.groupChatWhere(childChatId),
      create: {
        runtimeBindingId: this.runtimeBindingId,
        chatId: childChatId,
        displayName,
        enrollmentStatus: enrollGroup ? EnrollmentStatus.ENROLLED : EnrollmentStatus.DISCOVERED
      },
      update: {
        displayName,
        ...(enrollGroup ? { enrollmentStatus: EnrollmentStatus.ENROLLED } : {})
      },
      select: groupCommunityMetadataUpsertSelect
    });

    const metadata = await this.db.groupCommunityMetadata.upsert({
      where: { groupId: group.id },
      create: linkedCommunityChildRegistrationMetadataData(
        group.id,
        parentCommunityChatId,
        childChatId,
        displayName,
        input.metadataSource ?? 'platform.communityChild.create'
      ),
      update: linkedCommunityChildRegistrationMetadataData(
        group.id,
        parentCommunityChatId,
        childChatId,
        displayName,
        input.metadataSource ?? 'platform.communityChild.create'
      ),
      select: groupCommunityMetadataSelect
    });

    await this.autoEnrollInheritedCommunityGroup(group.id, childChatId, metadata, 'child-registered');
    if (input.unitId) {
      const pool = this.db.unitAuthority && await serving(this.db, input.unitId);
      const profile = pool ? pool.members.find(m => m.bindingId === this.runtimeBindingId)?.profileId : input.unitId;
      if (!profile) throw new Error('The creating bot no longer serves this unit.');
      await this.attach(profile, childChatId, displayName);
    }
    if (input.transport) {
      await this.refreshLinkedCommunityChildMetadata(group.id, childChatId, parentCommunityChatId, input.transport);
    }

    if (enrollGroup) await this.ensureCrewChild({ groupId: group.id, rootChatId: parentCommunityChatId });

    const status = await this.getGroupStatus(childChatId);
    if (!status) {
      throw new Error(`Registered community child group ${childChatId}, but no group status was found.`);
    }
    return status;
  }

  private async ensureCrewChild(request: ChildCoverageRequest): Promise<void> {
    if (!this.options.requestChildCoverage) return;
    const candidate = await crewChildCandidate(this.db, request);
    if (!candidate || candidate.child.runtimeBindingId !== this.runtimeBindingId) return;
    if (candidate.manager.runtimeBindingId === this.runtimeBindingId) await this.governCrewChild(request);
    else await this.options.requestChildCoverage(candidate.manager.runtimeBindingId, request);
    const current = await this.db.unitChat.findUnique({ where: { chatId: candidate.child.chatId }, select: { unitId: true } });
    if (current?.unitId !== candidate.unit.id) throw new Error('Community Governor did not adopt the linked subgroup.');
  }

  async governCrewChild(request: ChildCoverageRequest): Promise<void> {
    if (!this.options.topologyCoverage) throw new Error('Community Governor is unavailable.');
    const decision = await decideCrewChild(this.db, request, this.runtimeBindingId, this.options.topologyCoverage);
    if (!decision) return;
    const { child, manager, pluginId } = decision;
    await this.reconcileCommunityUnit(child, manager, true, pluginId, async tx => {
      const current = await crewChildCandidate(tx, request);
      if (!current || current.manager.id !== manager.id || current.child.chatId !== child.chatId
        || current.unit.id !== decision.unit.id || current.revision !== decision.revision) return false;
      const grant = await tx.topologyCoverageGrant.findUnique({ where: { rootGroupId_pluginId: { rootGroupId: manager.id, pluginId } } });
      return grant?.enabled === true && grant.runtimeBindingId === this.runtimeBindingId;
    });
  }

  /** A request can beat the post-create roster read. Don't claim it under a temporary group unit. */
  async prepareMembershipRequest(chatId: string, transport: TransportAdapter): Promise<void> {
    const group = await this.db.groupRegistry.findUnique({ where: this.groupChatWhere(chatId),
      select: { id: true, enrollmentStatus: true, standsAside: true, whatsAppDeparture: true,
        communityMetadata: { select: { linkedParentChatId: true, metadataSource: true } },
        capabilitySnapshots: { take: 1, select: { id: true } } } });
    if (!group || group.enrollmentStatus !== 'ENROLLED' || group.standsAside || group.whatsAppDeparture) return;
    let metadata = group.communityMetadata;
    if (metadata?.linkedParentChatId && metadata.metadataSource !== 'whatsmeow.GetGroupInfo') {
      const observed = await this.syncGroupCommunityMetadata(chatId, transport, undefined, 'event');
      if (observed?.linkedParentChatId) metadata = { linkedParentChatId: observed.linkedParentChatId, metadataSource: observed.metadataSource };
    }
    if (metadata?.linkedParentChatId) await this.ensureCrewChild({ groupId: group.id, rootChatId: metadata.linkedParentChatId });
    if (!group.capabilitySnapshots.length) await this.refreshCapabilitySnapshot(chatId, transport);
  }

  /** `memberCollection`: the people in its groups are its members (one welcome per person, member preferences). */
  async newScope(actorWid: string, kind: BotProfileKind, name: string, options: { memberCollection?: boolean | undefined } = {}): Promise<string> {
    await ensureWhatsAppAccount(this.db, this.whatsAppAccountId);
    const actor = await this.identityAddresses.ensureIdentity(actorWid);
    const memberCollection = options.memberCollection === true;
    const scope = await this.db.botProfile.create({
      data: { whatsAppAccountId: this.whatsAppAccountId, kind, name, createdByIdentityId: actor.id, memberCollection }
    });
    await this.audit.record({
      actorIdentityId: actor.id,
      unitId: scope.id,
      action: 'scope.created',
      targetJson: { kind, name }
    });
    return scope.id;
  }

  async attach(unitId: string, chatId: string, displayName?: string | undefined): Promise<void> {
    await ensureRuntimeBinding(this.db, this.runtimeBindingId, undefined, this.whatsAppAccountId);
    await this.clearDiscoverySuppression(chatId);
    // Bot Profiles v2: profiles are a shared library any bot may use (except another bot's own defaults).

    const scope = await this.db.botProfile.findFirst({
      where: { id: unitId, OR: [{ whatsAppAccountId: this.whatsAppAccountId }, { kind: { not: BotProfileKind.GLOBAL } }] },
      select: { id: true }
    });
    if (!scope) {
      throw new Error(`Unknown scope: ${unitId}`);
    }
    const effectiveDisplayName = displayName?.trim() || chatId;
    const group = await this.db.groupRegistry.upsert({
      where: this.groupChatWhere(chatId),
      create: { runtimeBindingId: this.runtimeBindingId, chatId, displayName: effectiveDisplayName, enrollmentStatus: EnrollmentStatus.ENROLLED },
      update: {
        enrollmentStatus: EnrollmentStatus.ENROLLED,
        ...(displayName?.trim() ? { displayName: effectiveDisplayName } : {})
      },
      select: {
        id: true,
        chatId: true,
        topologyCoverageGrants: {
          where: { enabled: true },
          select: { id: true }
        }
      }
    });
    await this.db.chatProfile.upsert({
      where: { botProfileId_groupId: { botProfileId: unitId, groupId: group.id } },
      create: { botProfileId: unitId, groupId: group.id, directlyAttached: true },
      update: { directlyAttached: true }
    });
    if (this.rootCoverageActive(group)) {
      await this.autoEnrollKnownCommunityChildren(group);
    }
  }

  async detach(unitId: string, chatId: string): Promise<number> {
    const group = await this.db.groupRegistry.findUnique({
      where: this.groupChatWhere(chatId),
      select: {
        id: true,
        chatId: true,
        topologyCoverageGrants: {
          where: { enabled: true },
          select: { id: true }
        }
      }
    });
    if (!group) {
      return 0;
    }
    const link = await this.db.chatProfile.findFirst({
      where: {
        botProfileId: unitId,
        groupId: group.id,
        botProfile: { whatsAppAccountId: this.whatsAppAccountId }
      },
      select: {
        id: true,
        directlyAttached: true,
        inheritedFromCommunityGroupId: true
      }
    });
    if (!link?.directlyAttached) {
      return 0;
    }
    if (link.inheritedFromCommunityGroupId) {
      await this.db.chatProfile.update({
        where: { id: link.id },
        data: { directlyAttached: false }
      });
    } else {
      await this.db.chatProfile.delete({ where: { id: link.id } });
    }
    if (this.rootCoverageActive(group)) {
      await this.autoEnrollKnownCommunityChildren(group);
    }
    return 1;
  }

  async health(chatId: string, transport: TransportAdapter): Promise<string> {
    const capabilities = await this.snapshotCapabilities(chatId, transport);
    return Object.entries(capabilities)
      .map(([key, value]) => `${key}=${value}`)
      .join('\n');
  }

  async snapshotCapabilities(chatId: string, transport: TransportAdapter): Promise<GroupCapabilities> {
    const capabilities = await transport.getGroupCapabilities(chatId);
    await this.syncCurrentGroupMembers(chatId, transport);
    await this.recordCapabilitySnapshot(chatId, capabilities);
    return capabilities;
  }

  private async listVisibleGroupRefreshTargets() {
    const activeGroups = await this.db.groupRegistry.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        enrollmentStatus: { in: [EnrollmentStatus.DISCOVERED, EnrollmentStatus.ENROLLED] }
      },
      select: { id: true, chatId: true, enrollmentStatus: true },
      orderBy: { id: 'asc' }
    });
    const suppressedChatIds = await this.suppressedDiscoveryChatIds(activeGroups.map((group) => group.chatId));
    return activeGroups.filter((group) => !suppressedChatIds.has(group.chatId));
  }

  async refreshCapabilitySnapshots(transport: TransportAdapter): Promise<GroupCapabilityRefreshResult> {
    const visibleGroups = await this.listVisibleGroupRefreshTargets();
    const failures: GroupCapabilityRefreshResult['failures'] = [];
    let snapshotCount = 0;
    for (const group of visibleGroups) {
      try {
        const capabilities = await transport.getGroupCapabilities(group.chatId);
        await this.storeCapabilitySnapshot(group.id, capabilities);
        snapshotCount += 1;
      } catch (error) {
        failures.push({
          chatId: group.chatId,
          message: error instanceof Error ? error.message : String(error)
        });
      }
    }

    return { groupCount: visibleGroups.length, snapshotCount, failures };
  }

  async refreshGroupStateSnapshots(transport: TransportAdapter, signal: AbortSignal) {
    const groups = await this.listVisibleGroupRefreshTargets();
    const failures: GroupCapabilityRefreshResult['failures'] = [];
    let snapshotCount = 0;
    let participantCount = 0;
    for (const [index, group] of groups.entries()) {
      signal.throwIfAborted();
      const enrolled = group.enrollmentStatus === EnrollmentStatus.ENROLLED;
      let rosterSynced = false;
      try {
        const roster = enrolled ? await this.syncGroupMemberSnapshot(group.chatId, transport, signal) : undefined;
        rosterSynced = Boolean(roster);
        participantCount += roster?.participantCount ?? 0;
        const capabilities = roster?.capabilities ?? await transport.getGroupCapabilities(group.chatId, { signal });
        await this.storeCapabilitySnapshot(group.id, capabilities);
        snapshotCount += 1;
      } catch (error) {
        signal.throwIfAborted();
        const rateLimit = findTransportRateLimitError(error);
        if (rateLimit) {
          return {
            groupCount: groups.length,
            snapshotCount,
            participantCount,
            failures,
            deferredGroupCount: groups.length - index,
            retryAt: rateLimit.retryAt
          };
        }
        if (enrolled && !rosterSynced && isTransportGroupNotFoundError(error)) {
          await this.markLeftFromAuthoritativeAbsence(group.chatId);
          continue;
        }
        failures.push({ chatId: group.chatId, message: error instanceof Error ? error.message : String(error) });
      }
    }
    return { groupCount: groups.length, snapshotCount, participantCount, failures, deferredGroupCount: 0 };
  }

  async refreshCapabilitySnapshot(chatId: string, transport: TransportAdapter): Promise<GroupCapabilities> {
    const capabilities = await transport.getGroupCapabilities(chatId);
    await this.recordCapabilitySnapshot(chatId, capabilities);
    return capabilities;
  }

  private async recordCapabilitySnapshot(chatId: string, capabilities: GroupCapabilities): Promise<void> {
    const group = await this.db.groupRegistry.findUnique({ where: this.groupChatWhere(chatId) });
    if (group) {
      await this.storeCapabilitySnapshot(group.id, capabilities);
    }
  }

  // Every reader uses only the newest snapshot of a group. An unchanged check moves that
  // snapshot's checkedAt instead of adding a row, so the table records changes, not polls.
  private async storeCapabilitySnapshot(groupId: string, capabilities: GroupCapabilities): Promise<void> {
    const next = pickGroupCapabilities(capabilities);
    const latest = await this.db.groupCapabilitySnapshot.findFirst({
      where: { groupId },
      orderBy: { checkedAt: 'desc' }
    });
    if (latest && GROUP_CAPABILITY_FIELDS.every((field) => latest[field] === next[field])) {
      await this.db.groupCapabilitySnapshot.update({
        where: { id: latest.id },
        data: { checkedAt: new Date() }
      });
      return;
    }
    await this.db.groupCapabilitySnapshot.create({
      data: { groupId, ...next }
    });
  }

  async recordWhatsAppMembership(
    chatId: string,
    observedAt: Date,
    departure: 'LEFT' | 'REMOVED' | 'UNKNOWN' | null
  ): Promise<void> {
    if (!chatId.endsWith('@g.us') || !Number.isFinite(observedAt.getTime())) return;
    await this.db.groupRegistry.updateMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        chatId,
        AND: [
          { OR: [{ membershipObservedAt: null }, { membershipObservedAt: { lt: observedAt } },
            ...(departure === 'LEFT' || departure === 'REMOVED'
              ? [{ membershipObservedAt: observedAt, whatsAppDeparture: 'UNKNOWN' as const }] : [])] },
          ...(departure === 'UNKNOWN' ? [{ OR: [{ whatsAppDeparture: null }, { whatsAppDeparture: 'UNKNOWN' as const }] }] : [])
        ]
      },
      data: { membershipObservedAt: observedAt, whatsAppDeparture: departure }
    });
  }

  async markLeft(chatId: string): Promise<number> {
    const result = await this.db.groupRegistry.updateMany({
      where: { runtimeBindingId: this.runtimeBindingId, chatId },
      data: { enrollmentStatus: EnrollmentStatus.LEFT }
    });
    return result.count;
  }

  /** 12-10: this bot dismantled the group (verified gone from WhatsApp): the crew's Chats page lists it as dismantled. */
  async recordDismantled(chatId: string, detail: { chatDeleted: boolean; parentChatId?: string }): Promise<void> {
    const group = await this.db.$transaction(async tx => {
      const row = await tx.groupRegistry.findUnique({ where: this.groupChatWhere(chatId),
        select: { id: true, communityMetadata: { select: { linkedParentChatId: true } } } });
      const link = await tx.unitChat.findUnique({ where: { chatId }, include: { unit: { select: { rootChatId: true, kind: true } } } });
      await tx.dismantledChat.upsert({ where: { chatId }, create: { chatId, runtimeBindingId: this.runtimeBindingId,
        via: detail.parentChatId ? 'community' : 'group', formerParentChatId: detail.parentChatId ?? row?.communityMetadata?.linkedParentChatId ?? (link?.unit.kind === 'COMMUNITY' && link.unit.rootChatId !== chatId ? link.unit.rootChatId : null),
        formerUnitId: link?.unitId ?? null, formerRelationOwner: link?.derivedByPluginId ?? null,
        ...(link ? { formerAttachment: { id: link.id, unitId: link.unitId, chatId, origin: link.origin, derivedByPluginId: link.derivedByPluginId, createdAt: link.createdAt.toISOString(), updatedAt: link.updatedAt.toISOString() } } : {}) }, update: {} });
      await tx.groupCommunityMetadata.updateMany({ where: { group: { chatId }, linkedParentChatId: { not: null } }, data: { linkedParentChatId: null } });
      await tx.operationalAssignment.updateMany({ where: { targetId: chatId, active: true },
        data: { active: false, revision: { increment: 1 } } });
      if (link?.unit.kind === 'COMMUNITY' && link.unit.rootChatId !== chatId)
        await tx.unitChat.deleteMany({ where: { chatId, unitId: link.unitId } });
      return row;
    });
    await this.audit.record({
      ...(group ? { groupId: group.id } : {}),
      action: GROUP_DISMANTLED_ACTION,
      targetJson: { chatId, runtimeBindingId: this.runtimeBindingId },
      metadataJson: { chatDeleted: detail.chatDeleted }
    });
  }

  async markLeftFromAuthoritativeAbsence(chatId: string): Promise<number> {
    const group = await this.db.groupRegistry.findUnique({
      where: this.groupChatWhere(chatId),
      select: { id: true, chatId: true, displayName: true, enrollmentStatus: true }
    });
    if (!group || group.enrollmentStatus !== EnrollmentStatus.ENROLLED) return 0;
    const result = await this.db.groupRegistry.updateMany({
      where: {
        id: group.id,
        runtimeBindingId: this.runtimeBindingId,
        enrollmentStatus: EnrollmentStatus.ENROLLED
      },
      data: { enrollmentStatus: EnrollmentStatus.LEFT }
    });
    if (result.count > 0) {
      await this.audit.record({
        groupId: group.id,
        action: 'group.authoritative_absence.reconciled',
        targetJson: {
          runtimeBindingId: this.runtimeBindingId,
          chatId: group.chatId,
          displayName: group.displayName,
          previousStatus: group.enrollmentStatus,
          newStatus: EnrollmentStatus.LEFT,
          retainedForArchiveLineage: true
        }
      });
    }
    return result.count;
  }

  async deleteFromManagement(chatId: string, reason: string): Promise<boolean> {
    const group = await this.db.groupRegistry.findUnique({
      where: this.groupChatWhere(chatId),
      select: {
        id: true,
        chatId: true,
        displayName: true,
        enrollmentStatus: true,
        managementMode: true,
        chatProfiles: {
          select: {
            botProfileId: true
          }
        }
      }
    });
    if (!group) {
      return false;
    }

    await this.audit.record({
      groupId: group.id,
      action: 'group.deletedFromManagement',
      targetJson: {
        runtimeBindingId: this.runtimeBindingId,
        chatId: group.chatId,
        displayName: group.displayName,
        previousStatus: group.enrollmentStatus,
        previousManagementMode: group.managementMode,
        previousUnitIds: group.chatProfiles.map((scope) => scope.botProfileId),
        reason
      }
    });
    await this.suppressDiscovery(group.chatId, group.displayName, reason);
    await this.db.groupRegistry.delete({ where: { id: group.id } });
    return true;
  }

  async syncCurrentGroupMembers(chatId: string, transport: TransportAdapter, joinedWids: readonly string[] = []): Promise<number> {
    const { participantCount, capabilities } = await this.syncGroupMemberSnapshot(chatId, transport, undefined, joinedWids);
    if (capabilities) await this.recordCapabilitySnapshot(chatId, capabilities);
    return participantCount;
  }

  private async syncGroupMemberSnapshot(chatId: string, transport: TransportAdapter, backgroundSignal?: AbortSignal, joinedWids: readonly string[] = []) {
    let confirmNewcomers = false;
    if (!backgroundSignal) {
      const enrolled = await this.db.groupRegistry.updateMany({
        where: {
          runtimeBindingId: this.runtimeBindingId,
          chatId,
          enrollmentStatus: EnrollmentStatus.ENROLLED
        },
        data: {
          participantSyncStatus: 'syncing',
          participantSyncError: null
        }
      });
      confirmNewcomers = joinedWids.length > 0 && enrolled.count > 0;
    }
    try {
      let participants: GroupParticipant[];
      let capabilities: GroupCapabilities | undefined;
      if (transport.getGroupParticipantSnapshot) {
        let snapshot = backgroundSignal
          ? await transport.getGroupParticipantSnapshot(chatId, { signal: backgroundSignal })
          : await transport.getGroupParticipantSnapshot(chatId);
        backgroundSignal?.throwIfAborted();
        // A join notification can arrive before GetGroupInfo includes the newcomer.
        // Only a member observed in the actual roster can acquire archive access.
        if (confirmNewcomers && !await this.rosterContainsJoinedMembers(snapshot.participants, joinedWids)) {
          await wait(2_000);
          snapshot = await transport.getGroupParticipantSnapshot(chatId);
        }
        participants = snapshot.participants;
        capabilities = snapshot.capabilities;
        if (snapshot.metadata) {
          if (snapshot.metadata.chatId !== chatId) {
            throw new Error('Authoritative participant snapshot metadata belongs to another group.');
          }
          const group = await this.db.groupRegistry.findUnique({
            where: this.groupChatWhere(chatId),
            select: { id: true }
          });
          if (group) {
            await this.persistGroupCommunityMetadataSnapshot(group.id, chatId, snapshot.metadata, snapshot.observedAt);
          }
        }
      } else {
        participants = backgroundSignal
          ? await transport.getGroupParticipants(chatId, { signal: backgroundSignal })
          : await transport.getGroupParticipants(chatId);
      }
      backgroundSignal?.throwIfAborted();
      const participantCount = await this.access.syncManagedGroupParticipants(chatId, participants, transport);
      return { participantCount, capabilities };
    } catch (error) {
      if (!backgroundSignal || (!backgroundSignal.aborted && !findTransportRateLimitError(error))) {
        await this.markParticipantSyncFailed(chatId, error);
      }
      throw error;
    }
  }

  private async rosterContainsJoinedMembers(participants: GroupParticipant[], joinedWids: readonly string[]): Promise<boolean> {
    return this.identityAddresses.rosterContainsPersistedIdentities(joinedWids, participants.map(participant => participant.wid), 'whatsmeow');
  }

  async syncEnrolledGroupMembers(transport: TransportAdapter) {
    const groups = await this.listGroups('ENROLLED');
    if (!groups.ok) throw new Error('Unable to list enrolled groups for participant refresh.');
    let participantCount = 0;
    const failures: Array<{ chatId: string; displayName: string; error: string }> = [];
    for (const group of groups.groups) {
      try {
        participantCount += await this.syncCurrentGroupMembers(group.chatId, transport);
      } catch (error) {
        if (isTransportGroupNotFoundError(error)) {
          await this.markLeftFromAuthoritativeAbsence(group.chatId);
          continue;
        }
        failures.push({ chatId: group.chatId, displayName: group.displayName, error: error instanceof Error ? error.message : String(error) });
      }
    }
    return { groupCount: groups.groups.length, participantCount, failures };
  }

  private async markParticipantSyncFailed(chatId: string, error: unknown): Promise<void> {
    const message = error instanceof Error ? error.message : String(error);
    await this.db.groupRegistry.updateMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        chatId,
        enrollmentStatus: EnrollmentStatus.ENROLLED
      },
      data: {
        participantSyncStatus: 'failed',
        participantSyncError: message.slice(0, 500)
      }
    });
  }

  private async syncGroupCommunityMetadataByGroupId(
    groupId: string,
    chatId: string,
    transport: TransportAdapter,
    trigger: TopologyCoverageTrigger = 'discovery'
  ): Promise<GroupCommunityMetadataSummary | null> {
    try {
      const snapshot = await transport.getGroupMetadataSnapshot(chatId);
      const communityMetadata = await this.persistGroupCommunityMetadataSnapshot(groupId, chatId, snapshot);
      await this.ensureParentCommunityGroup(communityMetadata.linkedParentChatId ?? undefined, chatId, transport);
      await this.autoEnrollInheritedCommunityGroup(groupId, chatId, communityMetadata, trigger);
      return toGroupCommunityMetadataSummary(communityMetadata);
    } catch (error) {
      logger.debug({ error, chatId }, 'Unable to sync group community metadata');
      return null;
    }
  }

  private async persistGroupCommunityMetadataSnapshot(
    groupId: string,
    chatId: string,
    snapshot: GroupMetadataSnapshot,
    observedAt = new Date()
  ): Promise<GroupCommunityMetadataRecord> {
    await this.backfillGroupDisplayName(groupId, chatId, snapshot.displayName);
    return this.db.groupCommunityMetadata.upsert({
      where: { groupId },
      create: groupCommunityMetadataData(groupId, snapshot, observedAt),
      update: groupCommunityMetadataData(groupId, snapshot, observedAt),
      select: groupCommunityMetadataSelect
    });
  }

  private async refreshLinkedCommunityChildMetadata(
    groupId: string,
    childChatId: string,
    parentCommunityChatId: string,
    transport: TransportAdapter
  ): Promise<void> {
    try {
      const snapshot = await transport.getGroupMetadataSnapshot(childChatId);
      await this.backfillGroupDisplayName(groupId, childChatId, snapshot.displayName);
      if (snapshot.linkedParent !== parentCommunityChatId) {
        logger.debug(
          { chatId: childChatId, parentCommunityChatId, linkedParent: snapshot.linkedParent },
          'Skipping community child metadata refresh because live metadata did not confirm the expected parent'
        );
        return;
      }
      const metadata = await this.db.groupCommunityMetadata.upsert({
        where: { groupId },
        create: groupCommunityMetadataData(groupId, snapshot),
        update: groupCommunityMetadataData(groupId, snapshot),
        select: groupCommunityMetadataSelect
      });
      await this.autoEnrollInheritedCommunityGroup(groupId, childChatId, metadata, 'child-registered');
    } catch (error) {
      logger.debug({ error, chatId: childChatId }, 'Unable to refresh registered community child metadata');
    }
  }

  /**
   * The registry name mirrors WhatsApp's group name. A rename made in WhatsApp itself (a person on their phone,
   * 2026-11-30: «Atualizações de Topo & Maré» → «Atualizações de Marcelo») reaches it here, from the metadata
   * sync; before, only a placeholder name was ever filled in, so plugins and the console kept the old name.
   * Same rows as setGroupSubject: the registry, the chat and the open archive scope links.
   */
  private async backfillGroupDisplayName(
    groupId: string,
    chatId: string,
    displayName: string | undefined
  ): Promise<void> {
    const normalized = cleanGroupDisplayName(chatId, displayName);
    if (!normalized) {
      return;
    }
    const group = await this.db.groupRegistry.findUnique({
      where: { id: groupId },
      select: { displayName: true, runtimeBindingId: true }
    });
    if (!group || group.displayName === normalized) {
      return;
    }
    if (isPlaceholderGroupDisplayName(group.displayName, chatId)) {
      await this.db.groupRegistry.update({ where: { id: groupId }, data: { displayName: normalized } });
      return;
    }
    logger.info({ chatId, groupId }, 'Group renamed in WhatsApp; following the new name');
    await this.db.$transaction(async (tx) => {
      await Promise.all([
        tx.groupRegistry.update({ where: { id: groupId }, data: { displayName: normalized } }),
        tx.waChat.updateMany({ where: { runtimeBindingId: group.runtimeBindingId, chatId }, data: { displayName: normalized } }),
        tx.waChatArchiveUnitLink.updateMany({
          where: { runtimeBindingId: group.runtimeBindingId, chatId, validUntil: null },
          data: { displayName: normalized }
        })
      ]);
    });
  }

  private async ensureParentCommunityGroup(
    parentChatId: string | undefined,
    childChatId: string,
    transport: TransportAdapter
  ): Promise<void> {
    if (!parentChatId || parentChatId === childChatId) {
      return;
    }
    if (await this.isDiscoverySuppressed(parentChatId)) {
      return;
    }

    const existing = await this.db.groupRegistry.findUnique({
      where: this.groupChatWhere(parentChatId),
      select: { id: true, displayName: true }
    });

    let snapshot: GroupMetadataSnapshot | undefined;
    try {
      snapshot = await transport.getGroupMetadataSnapshot(parentChatId);
    } catch (error) {
      logger.debug({ error, chatId: parentChatId }, 'Unable to sync parent community metadata');
    }

    const displayName = cleanGroupDisplayName(parentChatId, snapshot?.displayName) ?? parentChatId;
    const parent = existing ?? await this.db.groupRegistry.upsert({
      where: this.groupChatWhere(parentChatId),
      create: {
        runtimeBindingId: this.runtimeBindingId,
        chatId: parentChatId,
        displayName,
        enrollmentStatus: EnrollmentStatus.DISCOVERED
      },
      update: {},
      select: { id: true, displayName: true }
    });

    if (existing && isPlaceholderGroupDisplayName(existing.displayName, parentChatId) && displayName !== parentChatId) {
      await this.db.groupRegistry.update({
        where: { id: existing.id },
        data: { displayName }
      });
    }

    if (snapshot && snapshot.source !== 'not-found') {
      await this.db.groupCommunityMetadata.upsert({
        where: { groupId: parent.id },
        create: groupCommunityMetadataData(parent.id, snapshot),
        update: groupCommunityMetadataData(parent.id, snapshot),
        select: groupCommunityMetadataSelect
      });
    }
  }

  private async discoverKnownCommunityChildren(transport: TransportAdapter): Promise<KnownGroup[]> {
    const groupRegistry = this.db.groupRegistry as PrismaClient['groupRegistry'] & {
      findMany?: PrismaClient['groupRegistry']['findMany'];
    };
    if (!groupRegistry.findMany) {
      return [];
    }
    const communities = await groupRegistry.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        enrollmentStatus: { not: EnrollmentStatus.LEFT },
        OR: [
          { communityMetadata: { is: { isCommunity: true } } },
          { topologyCoverageGrants: { some: {} } }
        ]
      },
      select: {
        chatId: true,
        displayName: true
      }
    });
    const suppressedCommunityChatIds = await this.suppressedDiscoveryChatIds(communities.map((community) => community.chatId));
    const discovered: KnownGroup[] = [];
    for (const community of communities) {
      if (suppressedCommunityChatIds.has(community.chatId)) {
        continue;
      }
      discovered.push(...(await this.discoverLinkedCommunityChildren(community, transport)));
    }
    return discovered;
  }

  private async discoverLinkedCommunityChildren(
    communityGroup: { chatId: string },
    transport: TransportAdapter
  ): Promise<KnownGroup[]> {
    let linkedGroups: CommunityLinkedGroup[];
    try {
      linkedGroups = await transport.getCommunityLinkedGroups(communityGroup.chatId);
    } catch (error) {
      logger.debug({ error, chatId: communityGroup.chatId }, 'Unable to discover linked community child groups');
      return [];
    }

    const suppressedChatIds = await this.suppressedDiscoveryChatIds(linkedGroups.map((group) => group.chatId));
    const discovered: KnownGroup[] = [];
    for (const linkedGroup of linkedGroups) {
      if (
        !linkedGroup.chatId ||
        linkedGroup.chatId === communityGroup.chatId ||
        suppressedChatIds.has(linkedGroup.chatId)
      ) {
        continue;
      }
      const displayName = linkedGroup.displayName?.trim() || linkedGroup.chatId;
      const group = await this.db.groupRegistry.upsert({
        where: this.groupChatWhere(linkedGroup.chatId),
        create: {
          runtimeBindingId: this.runtimeBindingId,
          chatId: linkedGroup.chatId,
          displayName,
          enrollmentStatus: EnrollmentStatus.DISCOVERED
        },
        update: { displayName },
        select: groupCommunityMetadataUpsertSelect
      });
      const metadata = await this.db.groupCommunityMetadata.upsert({
        where: { groupId: group.id },
        create: linkedCommunityMetadataData(group.id, communityGroup.chatId, linkedGroup),
        update: linkedCommunityMetadataData(group.id, communityGroup.chatId, linkedGroup),
        select: groupCommunityMetadataSelect
      });
      await this.autoEnrollInheritedCommunityGroup(group.id, linkedGroup.chatId, metadata);
      discovered.push({ chatId: linkedGroup.chatId, displayName });
    }
    return discovered;
  }

  private async repairOrphanCommunityAnnouncements(transport: TransportAdapter): Promise<KnownGroup[]> {
    const groupRegistry = this.db.groupRegistry as PrismaClient['groupRegistry'] & {
      findMany?: PrismaClient['groupRegistry']['findMany'];
    };
    if (!groupRegistry.findMany) {
      return [];
    }
    const [communities, orphanAnnouncements] = await Promise.all([
      groupRegistry.findMany({
        where: {
          runtimeBindingId: this.runtimeBindingId,
          enrollmentStatus: { not: EnrollmentStatus.LEFT },
          OR: [
            { communityMetadata: { is: { isCommunity: true } } },
            { topologyCoverageGrants: { some: {} } }
          ]
        },
        select: {
          id: true,
          chatId: true,
          displayName: true
        }
      }),
      groupRegistry.findMany({
        where: {
          runtimeBindingId: this.runtimeBindingId,
          enrollmentStatus: { not: EnrollmentStatus.LEFT },
          communityMetadata: {
            is: {
              linkedParentChatId: null,
              isCommunityAnnounce: true
            }
          }
        },
        select: {
          id: true,
          chatId: true,
          displayName: true
        }
      })
    ]);
    if (communities.length === 0 || orphanAnnouncements.length === 0) {
      return [];
    }

    const suppressedCommunityChatIds = await this.suppressedDiscoveryChatIds(communities.map((community) => community.chatId));
    const suppressedOrphanChatIds = await this.suppressedDiscoveryChatIds(orphanAnnouncements.map((group) => group.chatId));
    const orphanByChatId = new Map(
      orphanAnnouncements
        .filter((group) => !suppressedOrphanChatIds.has(group.chatId))
        .map((group) => [group.chatId, group])
    );
    const repaired: KnownGroup[] = [];
    for (const community of communities) {
      if (suppressedCommunityChatIds.has(community.chatId) || orphanByChatId.size === 0) {
        continue;
      }

      let linkedGroups: CommunityLinkedGroup[];
      try {
        linkedGroups = await transport.getCommunityLinkedGroups(community.chatId);
      } catch (error) {
        logger.debug({ error, chatId: community.chatId }, 'Unable to repair orphan community announcement links');
        continue;
      }

      for (const linkedGroup of linkedGroups) {
        const orphan = orphanByChatId.get(linkedGroup.chatId);
        if (!orphan) {
          continue;
        }
        const displayName = linkedGroup.displayName?.trim() || orphan.displayName || linkedGroup.chatId;
        const metadata = await this.db.groupCommunityMetadata.upsert({
          where: { groupId: orphan.id },
          create: linkedCommunityAnnouncementMetadataData(orphan.id, community.chatId, linkedGroup.chatId, displayName, 'transport.communityLinkedGroups.repair', linkedGroup),
          update: linkedCommunityAnnouncementMetadataData(orphan.id, community.chatId, linkedGroup.chatId, displayName, 'transport.communityLinkedGroups.repair', linkedGroup),
          select: groupCommunityMetadataSelect
        });
        if (isPlaceholderGroupDisplayName(orphan.displayName, linkedGroup.chatId) && displayName !== linkedGroup.chatId) {
          await this.db.groupRegistry.update({
            where: { id: orphan.id },
            data: { displayName }
          });
        }
        await this.autoEnrollInheritedCommunityGroup(orphan.id, linkedGroup.chatId, metadata);
        orphanByChatId.delete(linkedGroup.chatId);
        repaired.push({ chatId: linkedGroup.chatId, displayName });
      }
    }
    return repaired;
  }

  private async suppressedDiscoveryChatIds(chatIds: string[]): Promise<Set<string>> {
    const delegate = this.discoverySuppressionDelegate();
    const uniqueChatIds = [...new Set(chatIds.filter(Boolean))];
    if (!delegate || uniqueChatIds.length === 0) {
      return new Set();
    }
    const rows = await delegate.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        chatId: { in: uniqueChatIds }
      },
      select: { chatId: true }
    });
    return new Set(rows.map((row) => row.chatId));
  }

  private async isDiscoverySuppressed(chatId: string): Promise<boolean> {
    return (await this.suppressedDiscoveryChatIds([chatId])).has(chatId);
  }

  private async suppressDiscovery(chatId: string, displayName: string | undefined, reason: string): Promise<void> {
    const delegate = this.discoverySuppressionDelegate();
    if (!delegate) {
      return;
    }
    const normalizedDisplayName = displayName ?? null;
    await delegate.upsert({
      where: {
        runtimeBindingId_chatId: {
          runtimeBindingId: this.runtimeBindingId,
          chatId
        }
      },
      create: {
        runtimeBindingId: this.runtimeBindingId,
        chatId,
        displayName: normalizedDisplayName,
        reason
      },
      update: {
        displayName: normalizedDisplayName,
        reason
      }
    });
  }

  private async clearDiscoverySuppression(chatId: string): Promise<void> {
    const delegate = this.discoverySuppressionDelegate();
    if (!delegate) {
      return;
    }
    await delegate.deleteMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        chatId
      }
    });
  }

  private discoverySuppressionDelegate(): PrismaClient['groupDiscoverySuppression'] | undefined {
    return (this.db as PrismaClient & {
      groupDiscoverySuppression?: PrismaClient['groupDiscoverySuppression'] | undefined;
    }).groupDiscoverySuppression;
  }

  /** Whether a change to this root must recompute its children: it follows the operator's grant. */
  private rootCoverageActive(group: { topologyCoverageGrants?: Array<{ id: string }> | undefined }): boolean {
    return (group.topologyCoverageGrants?.length ?? 0) > 0;
  }

  private async autoEnrollKnownCommunityChildren(communityGroup: {
    chatId: string;
  }, transport?: TransportAdapter | undefined): Promise<void> {
    if (!this.options.topologyCoverage) {
      await this.queueTopologyCoverageRequest(communityGroup.chatId, 'root-changed');
      return;
    }
    const children = await this.db.groupRegistry.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        communityMetadata: {
          linkedParentChatId: communityGroup.chatId
        }
      },
      include: {
        communityMetadata: {
          select: groupCommunityMetadataSelect
        }
      }
    });
    for (const child of children) {
      if (!child.communityMetadata) {
        continue;
      }
      await this.autoEnrollInheritedCommunityGroup(child.id, child.chatId, child.communityMetadata, 'root-changed');
    }
    if (transport) {
      await this.discoverLinkedCommunityChildren(communityGroup, transport);
    }
  }

  /** Recompute one root's children now (operator or migration request). */
  async reconcileTopologyCoverageRoot(rootChatId: string, transport?: TransportAdapter | undefined): Promise<number> {
    const children = await this.db.groupRegistry.findMany({
      where: {
        runtimeBindingId: this.runtimeBindingId,
        communityMetadata: { linkedParentChatId: rootChatId }
      },
      include: { communityMetadata: { select: groupCommunityMetadataSelect } }
    });
    for (const child of children) {
      if (child.communityMetadata) {
        await this.autoEnrollInheritedCommunityGroup(child.id, child.chatId, child.communityMetadata, 'reconcile');
      }
    }
    if (transport) {
      await this.discoverLinkedCommunityChildren({ chatId: rootChatId }, transport);
    }
    return children.length;
  }

  /**
   * Applies root changes queued by processes without plugins. Runs only where
   * the coverage provider is loaded. Returns how many requests it handled.
   */
  async processTopologyCoverageRequests(transport?: TransportAdapter | undefined, limit = 20): Promise<number> {
    if (!this.options.topologyCoverage) {
      return 0;
    }
    const requests = await this.db.topologyCoverageRequest.findMany({
      where: { runtimeBindingId: this.runtimeBindingId, processedAt: null },
      orderBy: { createdAt: 'asc' },
      take: limit
    });
    const handledRoots = new Set<string>();
    for (const request of requests) {
      let error: string | null = null;
      if (!handledRoots.has(request.rootChatId)) {
        handledRoots.add(request.rootChatId);
        try {
          await this.reconcileTopologyCoverageRoot(request.rootChatId, transport);
        } catch (caught) {
          error = caught instanceof Error ? caught.message : String(caught);
          logger.warn({ error: caught, rootChatId: request.rootChatId }, 'Queued topology coverage request failed');
        }
      }
      await this.db.topologyCoverageRequest.update({
        where: { id: request.id },
        data: { processedAt: new Date(), error }
      });
    }
    return requests.length;
  }

  private async queueTopologyCoverageRequest(rootChatId: string, reason: string): Promise<void> {
    await this.db.topologyCoverageRequest.create({
      data: { runtimeBindingId: this.runtimeBindingId, rootChatId, reason }
    });
  }

  private async autoEnrollInheritedCommunityGroup(
    groupId: string,
    chatId: string,
    metadata: GroupCommunityMetadataRecord,
    trigger: TopologyCoverageTrigger = 'child-registered'
  ): Promise<void> {
    const linkedParentChatId = metadata.linkedParentChatId;
    if (!linkedParentChatId || linkedParentChatId === chatId) {
      return;
    }

    const [group, communityGroup] = await Promise.all([
      this.db.groupRegistry.findUnique({
        where: { id: groupId },
        select: {
          id: true,
          chatId: true,
          displayName: true,
          enrollmentStatus: true,
          managementMode: true
        }
      }),
      this.db.groupRegistry.findUnique({
        where: this.groupChatWhere(linkedParentChatId),
        include: derivedRootInclude(this.whatsAppAccountId)
      })
    ]);
    if (!group || !communityGroup || isCoverageFrozen(group.enrollmentStatus)) {
      return;
    }
    // Managed communities supply one unit, even if bots use different profiles.
    const managed = this.db.unitAuthority && (await this.db.unitChat.findUnique({
      where: { chatId: linkedParentChatId },
      select: { unit: { select: { id: true, name: true, kind: true, rootChatId: true, authority: true } } }
    }))?.unit;
    if (managed?.authority && (managed.kind !== 'COMMUNITY' || managed.rootChatId !== linkedParentChatId
      || communityGroup.managementMode !== ManagementMode.MANAGE || communityGroup.enrollmentStatus !== EnrollmentStatus.ENROLLED
      || communityGroup.standsAside || communityGroup.whatsAppDeparture
      || !(await serving(this.db, managed.id))?.members.some(m => m.bindingId === this.runtimeBindingId))) return;
    const root: TopologyCoverageRoot = {
      id: communityGroup.id,
      chatId: communityGroup.chatId,
      displayName: communityGroup.displayName,
      managementMode: communityGroup.managementMode,
      attachedUnits: managed?.authority
        ? [{ id: managed.id, name: managed.name, kind: managed.kind, memberCollection: true }]
        : (communityGroup.chatProfiles ?? [])
        .map((link) => ({ id: link.botProfile.id, name: link.botProfile.name, kind: link.botProfile.kind, memberCollection: link.botProfile.memberCollection }))
    };
    const child = { ...group, isCommunityAnnounce: metadata.isCommunityAnnounce };
    const provider = this.options.topologyCoverage;
    if (!provider) {
      // Without a grant no plugin may decide, so only an authorized root needs the runtime.
      if ((communityGroup.topologyCoverageGrants?.length ?? 0) > 0) {
        await this.queueTopologyCoverageRequest(linkedParentChatId, `child:${chatId}`);
      }
      return;
    }
    const outcome = await provider.decide({ child, root, trigger, dryRun: false });
    if (outcome.kind === 'not-authorized') {
      return;
    }
    if (outcome.kind === 'denied') {
      // A failed or out-of-bounds provider grants nothing new and keeps what exists.
      await this.audit.record({
        groupId: group.id,
        action: 'group.coverage.denied',
        targetJson: { chatId, communityChatId: communityGroup.chatId, pluginId: outcome.pluginId, trigger },
        metadataJson: { reason: outcome.reason }
      });
      return;
    }
    const decision = providerOutcomeAsDecision(outcome)!;
    if (managed?.authority) {
      const owned = decision.unitIds.includes(managed.id);
      // Recheck the grant and ownership under the same lock as the move.
      // Derived ChatProfile links are maintained by the unit projection.
      await this.reconcileCommunityUnit(group, communityGroup, owned, outcome.pluginId, async tx => {
        const grant = await tx.topologyCoverageGrant.findUnique({ where: {
          rootGroupId_pluginId: { rootGroupId: communityGroup.id, pluginId: outcome.pluginId }
        }, include: { rootGroup: true } });
        if (!grant || grant.runtimeBindingId !== this.runtimeBindingId || grant.enabled !== (outcome.kind === 'decided')
          || grant.rootGroup.managementMode !== ManagementMode.MANAGE || grant.rootGroup.enrollmentStatus !== EnrollmentStatus.ENROLLED
          || grant.rootGroup.standsAside || grant.rootGroup.whatsAppDeparture) return false;
        const pool = await serving(tx, managed.id);
        if (!pool || pool.owner.revision !== managed.authority?.revision ||
          !pool.members.some(m => m.bindingId === this.runtimeBindingId)) return false;
        const rootLink = await tx.unitChat.findUnique({ where: { chatId: linkedParentChatId } });
        if (rootLink?.unitId !== managed.id) return false;
        const current = await tx.unitChat.findUnique({ where: { chatId }, include: { unit: { select: { authority: true } } } });
        if (current && current.unitId !== managed.id &&
          (current.origin !== 'DIRECT' || current.unitId !== ownGroupUnitId(chatId) || current.unit.authority)) return false;
        const child = await tx.groupRegistry.findFirst({ where: { id: group.id, chatId, runtimeBindingId: this.runtimeBindingId,
          standsAside: false, whatsAppDeparture: null, enrollmentStatus: { in: ['ENROLLED','DISCOVERED'] },
          communityMetadata: { linkedParentChatId } } });
        if (!child || await tx.dismantledChat.findUnique({ where: { chatId } })) return false;
        if (owned && child.enrollmentStatus !== EnrollmentStatus.ENROLLED) {
          if (!decision.enroll) return false;
          await tx.groupRegistry.update({ where: { id: group.id }, data: { enrollmentStatus: EnrollmentStatus.ENROLLED } });
        }
        return true;
      });
      return;
    }
    await this.applyTopologyCoverage(group, communityGroup, root, decision, linkedParentChatId, outcome.pluginId);
  }

  /** Host enforcement and bookkeeping for a plugin decision. */
  private async applyTopologyCoverage(
    group: { id: string; chatId: string; displayName: string | null; enrollmentStatus: EnrollmentStatus; managementMode: ManagementMode },
    communityGroup: { id: string; chatId: string; managementMode: ManagementMode },
    root: TopologyCoverageRoot,
    decision: TopologyCoverageDecision,
    linkedParentChatId: string,
    derivedByPluginId: string
  ): Promise<void> {
    const chatId = group.chatId;
    const allowedUnitIds = new Set(root.attachedUnits.map((scope) => scope.id));
    const inheritedScopes = root.attachedUnits.filter((scope) =>
      decision.unitIds.includes(scope.id) && allowedUnitIds.has(scope.id)
    );
    // B.2 (12-10): the community's unit is shared by every bot, so only a bot that manages the community's main group
    // with a profile there may move chats in or out of it. An observer's decision (no profile at the root: it covers
    // nothing) changed only its own links; 12-10 09:33Z GIZ's took a linked group out of Topo & Maré for every bot.
    const governsUnit = communityGroup.managementMode === ManagementMode.MANAGE && root.attachedUnits.length > 0;
    if (inheritedScopes.length === 0) {
      await this.reconcileInheritedScopeLinks(group.id, communityGroup.id, [], derivedByPluginId);
      if (governsUnit) await this.reconcileCommunityUnit(group, communityGroup, false, derivedByPluginId);
      return;
    }

    const existingLinks = await this.db.chatProfile.findMany({
      where: {
        groupId: group.id,
        botProfileId: { in: inheritedScopes.map((scope) => scope.id) }
      },
      select: {
        botProfileId: true,
        inheritedFromCommunityGroupId: true
      }
    });
    const inheritedBefore = new Set(existingLinks
      .filter((link) => link.inheritedFromCommunityGroupId === communityGroup.id)
      .map((link) => link.botProfileId));
    const shouldEnroll = decision.enroll && group.enrollmentStatus !== EnrollmentStatus.ENROLLED;
    const nextEnrollmentStatus = shouldEnroll ? EnrollmentStatus.ENROLLED : group.enrollmentStatus;
    // Older plugins read this field on coverage events. Actual coverage now authorizes dispatch.
    const nextManagementMode = nextEnrollmentStatus === EnrollmentStatus.ENROLLED ? ManagementMode.MANAGE : ManagementMode.OBSERVE;
    if (shouldEnroll) {
      await this.db.groupRegistry.update({ where: { id: group.id }, data: { enrollmentStatus: nextEnrollmentStatus } });
    }
    await this.reconcileInheritedScopeLinks(
      group.id,
      communityGroup.id,
      inheritedScopes.map((scope) => scope.id),
      derivedByPluginId
    );
    if (governsUnit) await this.reconcileCommunityUnit(group, communityGroup, true, derivedByPluginId);

    for (const communityScope of inheritedScopes) {
      const newlyInherited = !inheritedBefore.has(communityScope.id);
      if (shouldEnroll || newlyInherited) {
        await this.audit.record({
          unitId: communityScope.id,
          groupId: group.id,
          action: 'group.community.auto_enrolled',
          targetJson: {
            chatId,
            communityChatId: communityGroup.chatId,
            communityUnitId: communityScope.id,
            previousStatus: group.enrollmentStatus,
            newStatus: nextEnrollmentStatus,
            previousManagementMode: group.managementMode,
            newManagementMode: nextManagementMode,
            mode: nextManagementMode,
            linkedParentChatId,
            ...(derivedByPluginId ? { derivedByPluginId } : {})
          }
        });
      }
      if (shouldEnroll || newlyInherited) {
        await this.options.onGroupUnitCovered?.({
          unitId: communityScope.id,
          groupId: group.id,
          groupWid: group.chatId,
          ...(group.displayName ? { groupDisplayName: group.displayName } : {}),
          managementMode: nextManagementMode,
          source: 'community-inheritance',
          ...(derivedByPluginId ? { derivedByPluginId } : {}),
          communityGroupWid: communityGroup.chatId,
          linkedParentChatId,
          previousEnrollmentStatus: group.enrollmentStatus,
          newEnrollmentStatus: nextEnrollmentStatus,
          previousManagementMode: group.managementMode,
          newManagementMode: nextManagementMode
        });
      }
    }
  }

  /** Reconcile newly visible chats without overriding personal choices. */
  private async applyCrewRulesToDiscoveredChats(chatIds: string[]): Promise<void> {
    if (!chatIds.length) return;
    const applied = await discoverCrewChats(this.db, this.runtimeBindingId, chatIds).catch((error: unknown) => {
      logger.warn({ error, chats: chatIds.length }, 'Applying crew profiles to new groups failed');
      return null;
    });
    if (!applied) return;
    await this.audit.record({
      action: 'runtime.crew.profile_inherited',
      targetJson: { crewId: applied.crewId, bindingId: this.runtimeBindingId, chats: applied.chats },
      metadataJson: { trigger: 'discovery' }
    });
  }

  /**
   * Bot Profiles v2: the Governor's decision also says whether the community owns the child chat (its unit: data,
   * members, archive). Until v2 is on, units are not kept in step with links (the switch-on sync does that).
   */
  private async reconcileCommunityUnit(
    group: { id: string; chatId: string },
    communityGroup: { id: string; chatId: string },
    owned: boolean,
    derivedByPluginId: string,
    stillAuthorized?: (tx: Prisma.TransactionClient) => Promise<boolean>
  ): Promise<void> {

    const input = { rootChatId: communityGroup.chatId, childChatId: group.chatId, pluginId: derivedByPluginId };
    const move = (tx: Prisma.TransactionClient) => owned ? joinCommunityUnit(tx, input) : leaveCommunityUnit(tx, input);
    const change = this.db.unitAuthority ? await this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext(${CREWS_SETTING_KEY}))`;
      if (stillAuthorized && !await stillAuthorized(tx)) return { kind: 'unchanged' as const, unitId: null };
      const result = await move(tx);
      if (result.kind === 'unchanged') return result;
      const previous = result.kind === 'joined' ? result.fromUnitId : result.unitId;
      const destination = result.kind === 'joined' ? result.unitId : result.toUnitId;
      const ids = [previous, destination].flatMap(id => id ? [id] : []);
      await tx.unitAuthority.updateMany({ where: { unitId: { in: ids } }, data: { revision: { increment: 1 } } });
      if (destination && await tx.unitAuthority.findUnique({ where: { unitId: destination } })) {
        await projectUnit(tx, destination);
      } else if (previous) {
        const obsolete = await tx.chatProfile.findMany({ where: {
          group: { chatId: group.chatId }, botProfile: { ownership: { unitId: previous } }
        }, select: { id: true } });
        if (obsolete.length) {
          const id = { in: obsolete.map(row => row.id) };
          if (await tx.assistantPersonalityRoom.count({ where: { chatProfileId: id } }))
            throw new Error('Review historical voice rooms before moving this chat.');
          await tx.chatProfile.deleteMany({ where: { id } });
          await tx.operationalAssignment.updateMany({ where: { targetId: group.chatId, active: true },
            data: { active: false, revision: { increment: 1 } } });
        }
      }
      return result;
    }, { isolationLevel: 'Serializable' }) : await move(this.db);
    if (change.kind === 'unchanged') return;
    await this.audit.record({
      groupId: group.id,
      action: change.kind === 'joined' ? 'unit.chat.joined_community' : 'unit.chat.left_community',
      targetJson: { chatId: group.chatId, communityChatId: communityGroup.chatId, unitId: change.unitId,
        ...(change.kind === 'joined' ? { fromUnitId: change.fromUnitId } : { toUnitId: change.toUnitId }) },
      metadataJson: { derivedByPluginId }
    });
  }

  private async directCommunityScopes(communityGroupId: string): Promise<
    Array<Pick<GroupScopeSummary, 'id' | 'name' | 'kind'>>
  > {
    // Bot Profiles v2: the profile this bot uses on the root, wherever it comes from (profiles are a shared library;
    // the community is the root's unit, not a member collection).

    const links = await this.db.chatProfile.findMany({
      where: {
        groupId: communityGroupId,
        directlyAttached: true,
      },
      include: {
        botProfile: {
          select: {
            id: true,
            name: true,
            kind: true
          }
        }
      },
      orderBy: { id: 'asc' }
    });
    return links.map((link) => link.botProfile);
  }

  private async reconcileInheritedScopeLinks(
    childGroupId: string,
    communityGroupId: string,
    inheritedUnitIds: string[],
    derivedByPluginId: string
  ): Promise<void> {
    const desiredUnitIds = new Set(inheritedUnitIds);
    const existing = await this.db.chatProfile.findMany({
      where: {
        groupId: childGroupId,
        inheritedFromCommunityGroupId: { not: null }
      },
      select: {
        id: true,
        botProfileId: true,
        directlyAttached: true,
        inheritedFromCommunityGroupId: true
      }
    });
    for (const link of existing) {
      if (
        link.inheritedFromCommunityGroupId === communityGroupId &&
        desiredUnitIds.has(link.botProfileId)
      ) {
        continue;
      }
      if (link.directlyAttached) {
        await this.db.chatProfile.update({
          where: { id: link.id },
          data: { inheritedFromCommunityGroupId: null, derivedByPluginId: null, derivedAt: null }
        });
      } else {
        await this.db.chatProfile.delete({ where: { id: link.id } });
      }
      // Never silent (12-01: four T&M groups lost their inherited links at a bot's first start with no trace).
      await this.audit.record({
        unitId: link.botProfileId,
        groupId: childGroupId,
        action: link.directlyAttached ? 'group.community.inheritance_cleared' : 'group.community.inheritance_withdrawn',
        targetJson: { linkId: link.id, inheritedFromCommunityGroupId: link.inheritedFromCommunityGroupId },
        metadataJson: { decidedRootGroupId: communityGroupId, decidedUnitIds: [...desiredUnitIds], derivedByPluginId }
      });
    }
    for (const unitId of desiredUnitIds) {
      await this.db.chatProfile.upsert({
        where: {
          botProfileId_groupId: {
            botProfileId: unitId,
            groupId: childGroupId
          }
        },
        // Every derived link records the plugin that asked for it.
        create: {
          botProfileId: unitId,
          groupId: childGroupId,
          directlyAttached: false,
          inheritedFromCommunityGroupId: communityGroupId,
          derivedByPluginId,
          derivedAt: new Date()
        },
        update: {
          inheritedFromCommunityGroupId: communityGroupId,
          derivedByPluginId
        }
      });
    }
  }

  private async removeInheritedCommunityScopes(communityGroupId: string): Promise<void> {
    await this.db.chatProfile.updateMany({
      where: {
        inheritedFromCommunityGroupId: communityGroupId,
        directlyAttached: true
      },
      data: { inheritedFromCommunityGroupId: null, derivedByPluginId: null, derivedAt: null }
    });
    await this.db.chatProfile.deleteMany({
      where: {
        inheritedFromCommunityGroupId: communityGroupId,
        directlyAttached: false
      }
    });
  }

  private async resolveListFilter(filterInput?: string | undefined): Promise<
    | { ok: true; filter?: { kind: 'status'; status: EnrollmentStatus } | { kind: 'unit'; unitId: string } | undefined }
    | { ok: false; filter: string; statuses: string[] }
  > {
    const filter = filterInput?.trim();
    if (!filter) {
      return { ok: true };
    }

    const status = normalizeEnrollmentStatus(filter);
    if (status) {
      return { ok: true, filter: { kind: 'status', status } };
    }

    // Bot Profiles v2: this bot's groups may use any profile of the shared library.
    const scope = await this.db.botProfile.findFirst({
      where: { id: filter, ...usableProfileWhere(this.whatsAppAccountId) },
      select: { id: true }
    });
    if (scope) {
      return { ok: true, filter: { kind: 'unit', unitId: scope.id } };
    }

    return { ok: false, filter, statuses: GROUP_ENROLLMENT_STATUSES };
  }

  private async updateGroupState(input: {
    actorWid: string;
    groupId: string;
    previousStatus: EnrollmentStatus;
    data: {
      enrollmentStatus: EnrollmentStatus;
      managementMode: ManagementMode;
    };
    auditAction: string;
  }): Promise<GroupStateMutationResult> {
    const [actor, group] = await Promise.all([
      this.identityAddresses.ensureIdentity(input.actorWid),
      this.db.groupRegistry.update({
        where: { id: input.groupId },
        data: input.data,
        include: groupInspectionInclude
      })
    ]);
    await this.audit.record({
      actorIdentityId: actor.id,
      groupId: group.id,
      action: input.auditAction,
      targetJson: {
        chatId: group.chatId,
        previousStatus: input.previousStatus,
        newStatus: group.enrollmentStatus,
        mode: group.managementMode,
        preservedUnitIds: group.chatProfiles.map((link) => link.botProfileId)
      }
    });
    return {
      kind: 'updated',
      previousStatus: input.previousStatus,
      group: await this.toGroupInspectionSummary(group)
    };
  }

  private async toGroupInspectionSummary(group: GroupInspectionRecord): Promise<GroupInspectionSummary> {
    // (groupId, checkedAt) is indexed; fetch only one row for this group.
    const latestCapability = await this.db.groupCapabilitySnapshot.findFirst({
      where: { groupId: group.id },
      orderBy: { checkedAt: 'desc' },
      select: {
        botIsMember: true,
        botIsAdmin: true,
        botIsSuperAdmin: true,
        checkedAt: true
      }
    });
    return toGroupInspectionSummary(group, latestCapability);
  }

  private async auditCommunityPolicyMutation(
    actorWid: string,
    groupId: string,
    action: string,
    targetJson: Record<string, unknown>
  ): Promise<void> {
    const actor = await this.identityAddresses.ensureIdentity(actorWid);
    await this.audit.record({
      actorIdentityId: actor.id,
      groupId,
      action,
      targetJson
    });
  }

  private groupChatWhere(chatId: string): Prisma.GroupRegistryWhereUniqueInput {
    return {
      runtimeBindingId_chatId: {
        runtimeBindingId: this.runtimeBindingId,
        chatId
      }
    };
  }
}

function toGroupInspectionSummary(group: GroupInspectionRecord, latestCapability: GroupCapabilitySummary | null): GroupInspectionSummary {
  // The root's inheritance state is its latest coverage grant.
  const coverageGrant = group.topologyCoverageGrants?.[0];
  return {
    id: group.id,
    chatId: group.chatId,
    displayName: group.displayName,
    enrollmentStatus: group.enrollmentStatus,
    whatsAppDeparture: group.whatsAppDeparture ?? undefined,
    membershipObservedAt: group.membershipObservedAt ?? undefined,
    managementMode: group.enrollmentStatus === EnrollmentStatus.ENROLLED && group.chatProfiles.length ? ManagementMode.MANAGE : ManagementMode.OBSERVE,
    participantsSyncedAt: group.participantsSyncedAt ?? undefined,
    participantSyncStatus: group.participantSyncStatus ?? undefined,
    participantSyncError: group.participantSyncError ?? undefined,
    scopes: group.chatProfiles.map((link) => ({
      id: link.botProfile.id,
      name: link.botProfile.name,
      kind: link.botProfile.kind,
      memberCollection: link.botProfile.memberCollection,
      parentProfileId: link.botProfile.parentProfileId ?? undefined,
      parentName: link.botProfile.parent?.name,
      directlyAttached: link.directlyAttached,
      inheritedFromCommunityChatId: link.inheritedFromCommunityGroup?.chatId,
      inheritedFromCommunityName: link.inheritedFromCommunityGroup?.displayName,
      ...(link.derivedByPluginId ? { derivedByPluginId: link.derivedByPluginId } : {})
    })).sort(compareScopes),
    createdAt: group.createdAt,
    updatedAt: group.updatedAt,
    ...(group.communityMetadata
      ? { communityMetadata: toGroupCommunityMetadataSummary(group.communityMetadata) }
      : {}),
    ...(coverageGrant
      ? {
          coveragePolicy: {
            enabled: coverageGrant.enabled,
            createdAt: coverageGrant.createdAt,
            updatedAt: coverageGrant.updatedAt
          }
        }
      : {}),
    ...(latestCapability
      ? {
          latestCapability: {
            botIsMember: latestCapability.botIsMember,
            botIsAdmin: latestCapability.botIsAdmin,
            botIsSuperAdmin: latestCapability.botIsSuperAdmin,
            checkedAt: latestCapability.checkedAt
          }
        }
      : {})
  };
}

function groupCommunityMetadataData(
  groupId: string,
  snapshot: GroupMetadataSnapshot,
  observedAt = new Date()
): Prisma.GroupCommunityMetadataUncheckedCreateInput {
  return {
    groupId,
    linkedParentChatId: snapshot.linkedParent ?? null,
    isCommunity: snapshot.isCommunity ?? null,
    isCommunityAnnounce: snapshot.isCommunityAnnounce ?? null,
    isHidden: snapshot.isHidden ?? null,
    visibilityObservedAt: snapshot.isHidden === undefined ? null : observedAt,
    metadataSource: snapshot.source,
    metadataKeysJson: snapshot.metadataKeys,
    rawJson: snapshot.raw === undefined || snapshot.raw === null ? Prisma.JsonNull : snapshot.raw,
    observedAt
  };
}

function cleanGroupDisplayName(chatId: string, displayName: string | undefined): string | undefined {
  const trimmed = displayName?.trim();
  if (!trimmed || trimmed === chatId || trimmed === 'Unnamed group') {
    return undefined;
  }
  return trimmed;
}

function isPlaceholderGroupDisplayName(displayName: string | null | undefined, chatId: string): boolean {
  const trimmed = displayName?.trim();
  return !trimmed || trimmed === chatId || trimmed === 'Unnamed group';
}

function linkedCommunityMetadataData(
  groupId: string,
  linkedParentChatId: string,
  linkedGroup: CommunityLinkedGroup
): Prisma.GroupCommunityMetadataUncheckedCreateInput {
  const isCommunityAnnounce = linkedGroup.isGeneralSubgroup === true
    ? false
    : linkedGroup.isCommunityAnnounce ?? linkedGroup.isDefaultSubgroup ?? null;
  return {
    groupId,
    linkedParentChatId,
    isCommunity: false,
    isCommunityAnnounce,
    ...(linkedGroup.isHidden !== undefined ? { isHidden: linkedGroup.isHidden, visibilityObservedAt: new Date() } : {}),
    metadataSource: 'transport.communityLinkedGroups',
    metadataKeysJson: ['id', 'subject', 'size'],
    rawJson: {
      chatId: linkedGroup.chatId,
      ...(linkedGroup.displayName ? { displayName: linkedGroup.displayName } : {}),
      ...(linkedGroup.participantCount !== undefined ? { participantCount: linkedGroup.participantCount } : {}),
      ...(linkedGroup.isCommunityAnnounce !== undefined ? { isCommunityAnnounce: linkedGroup.isCommunityAnnounce } : {}),
      ...(linkedGroup.isDefaultSubgroup !== undefined ? { isDefaultSubgroup: linkedGroup.isDefaultSubgroup } : {}),
      ...(linkedGroup.isGeneralSubgroup !== undefined ? { isGeneralSubgroup: linkedGroup.isGeneralSubgroup } : {})
    },
    observedAt: new Date()
  };
}

function linkedCommunityChildRegistrationMetadataData(
  groupId: string,
  linkedParentChatId: string,
  childChatId: string,
  displayName: string | undefined,
  metadataSource: string
): Prisma.GroupCommunityMetadataUncheckedCreateInput {
  return {
    groupId,
    linkedParentChatId,
    isCommunity: false,
    isCommunityAnnounce: false,
    metadataSource,
    metadataKeysJson: ['createdGroupChatId', 'parentCommunityChatId'],
    rawJson: {
      createdGroupChatId: childChatId,
      parentCommunityChatId: linkedParentChatId,
      ...(displayName ? { displayName } : {})
    },
    observedAt: new Date()
  };
}

function linkedCommunityAnnouncementMetadataData(
  groupId: string,
  linkedParentChatId: string,
  announcementGroupChatId: string,
  displayName: string | undefined,
  metadataSource: string,
  linkedGroup?: CommunityLinkedGroup | undefined
): Prisma.GroupCommunityMetadataUncheckedCreateInput {
  return {
    groupId,
    linkedParentChatId,
    isCommunity: false,
    isCommunityAnnounce: true,
    metadataSource,
    metadataKeysJson: ['announcementGroupChatId', 'parentCommunityChatId'],
    rawJson: {
      announcementGroupChatId,
      parentCommunityChatId: linkedParentChatId,
      ...(displayName ? { displayName } : {}),
      ...(linkedGroup?.participantCount !== undefined ? { participantCount: linkedGroup.participantCount } : {}),
      ...(linkedGroup?.isDefaultSubgroup !== undefined ? { isDefaultSubgroup: linkedGroup.isDefaultSubgroup } : {}),
      ...(linkedGroup?.isGeneralSubgroup !== undefined ? { isGeneralSubgroup: linkedGroup.isGeneralSubgroup } : {})
    },
    observedAt: new Date()
  };
}

function toGroupCommunityMetadataSummary(
  metadata: GroupCommunityMetadataRecord
): GroupCommunityMetadataSummary {
  return {
    linkedParentChatId: metadata.linkedParentChatId ?? undefined,
    isCommunity: metadata.isCommunity ?? undefined,
    isCommunityAnnounce: metadata.isCommunityAnnounce ?? undefined,
    isHidden: metadata.isHidden ?? undefined,
    visibilityObservedAt: metadata.visibilityObservedAt ?? undefined,
    metadataSource: metadata.metadataSource,
    observedAt: metadata.observedAt
  };
}

function toCommunityInheritancePolicySummary(
  communityGroup: {
    chatId: string;
    displayName: string;
    chatProfiles?: Array<{
      botProfile: Pick<GroupScopeSummary, 'id' | 'name' | 'kind'>;
    }>;
  },
  policy: { enabled: boolean; createdAt?: Date | undefined; updatedAt?: Date | undefined } | null | undefined,
  inheritedScopes = communityGroup.chatProfiles?.map((link) => link.botProfile) ?? []
): CommunityInheritancePolicySummary {
  return {
    communityChatId: communityGroup.chatId,
    communityName: communityGroup.displayName,
    enabled: policy?.enabled ?? false,
    inheritedScopes,
    createdAt: policy?.createdAt,
    updatedAt: policy?.updatedAt
  };
}

function uniqueKnownGroups(groups: KnownGroup[]): KnownGroup[] {
  const byChatId = new Map<string, KnownGroup>();
  for (const group of groups) {
    if (!byChatId.has(group.chatId)) {
      byChatId.set(group.chatId, group);
    }
  }
  return [...byChatId.values()];
}

function isGroupChatId(chatId: string): boolean {
  return chatId.trim().toLowerCase().endsWith('@g.us');
}

function normalizeEnrollmentStatus(input: string): EnrollmentStatus | undefined {
  const normalized = input.trim().toUpperCase().replace(/-/g, '_');
  return GROUP_ENROLLMENT_STATUSES.find((status) => status === normalized);
}

function compareGroups(left: GroupInspectionSummary, right: GroupInspectionSummary): number {
  return left.enrollmentStatus.localeCompare(right.enrollmentStatus) ||
    left.displayName.localeCompare(right.displayName) ||
    left.chatId.localeCompare(right.chatId);
}

function compareScopes(left: GroupScopeSummary, right: GroupScopeSummary): number {
  return left.name.localeCompare(right.name) ||
    left.kind.localeCompare(right.kind) ||
    left.id.localeCompare(right.id);
}

const GROUP_CAPABILITY_FIELDS = [
  'botIsMember',
  'botIsAdmin',
  'botIsSuperAdmin',
  'canSend',
  'canChangeInfo',
  'canAddMembers',
  'canRemoveMembers',
  'canPromoteDemote',
  'canDeleteMessages',
  'canApproveMembers',
  'canManageInvite',
  'canSetSubject',
  'canSetDescription'
] as const satisfies ReadonlyArray<keyof GroupCapabilities>;

function pickGroupCapabilities(capabilities: GroupCapabilities): GroupCapabilities {
  return Object.fromEntries(
    GROUP_CAPABILITY_FIELDS.map((field) => [field, capabilities[field] === true])
  ) as unknown as GroupCapabilities;
}
