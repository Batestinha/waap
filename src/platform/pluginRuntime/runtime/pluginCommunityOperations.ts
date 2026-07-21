import type { PrismaClient } from '@prisma/client';
import { EnrollmentStatus } from '@prisma/client';
import type { ChatArchivePolicy, ChatArchiveReplayResult, ChatArchiveService } from '../../chatArchive';
import type { RuntimeConfigService } from '../../config/configModel';
import type { AppConfig } from '../../config/runtimeConfig';
import { dismantleManagedGroupWithArchiveReplay } from '../../governance/groups/groupDismantleRunner';
import type { DismantleManagedGroupResult } from '../../governance/groups/groupLifecycle';
import type { GroupManager } from '../../governance/groups/groupManager';
import type { CreatedGroup, TransportAdapter } from '../../transport/transportTypes';

export interface PluginCommunityOperationsDeps {
  db: PrismaClient;
  whatsAppAccountId: string;
  runtimeBindingId?: string | undefined;
  config: AppConfig;
  runtimeConfig: RuntimeConfigService;
  groups: GroupManager;
  transport: TransportAdapter;
  chatArchive: ChatArchiveService;
}

export interface PluginCommunityOperations {
  communityGroupWidForScope(scopeId: string): Promise<string | undefined>;
  communityAnnouncementGroupWidForScope(scopeId: string): Promise<string | undefined>;
  communityParentGroupWidForGroup(groupWid: string): Promise<string | undefined>;
  isCommunityChildGroup(groupWid: string): Promise<boolean>;
  ensureChatArchivePolicyForScope(scopeId: string): Promise<ChatArchivePolicy>;
  createManagedCommunitySubgroup(input: {
    scopeId: string;
    actorWid: string;
    title: string;
    description?: string | undefined;
    participantWids: string[];
    parentCommunityWid: string;
    creationPolicy: ManagedCommunitySubgroupCreationPolicy;
  }): Promise<{
    created: CreatedGroup;
    participantCount?: number | undefined;
  }>;
  createGroup(input: {
    title: string;
    participantWids: string[];
    parentGroupWid?: string | undefined;
    autoSendInviteV4?: boolean | undefined;
  }): Promise<CreatedGroup>;
  registerManagedGroup(input: {
    scopeId: string;
    chatId: string;
    displayName?: string | undefined;
  }): Promise<void>;
  detachManagedGroup(input: {
    scopeId: string;
    chatId: string;
  }): Promise<void>;
  removeParticipant(chatId: string, participantWid: string): Promise<void>;
  leaveGroup(chatId: string): Promise<void>;
  dismantleManagedGroup(input: {
    scopeId: string;
    chatId: string;
    reason?: string | undefined;
  }): Promise<{
    chatId: string;
    removedWids: string[];
    failedRemovals: Array<{ wid: string; reason: string }>;
    archiveReplay: ChatArchiveReplayResult;
    steps: DismantleManagedGroupResult['steps'];
    linkedParentChatId?: string | undefined;
    communityUnlinked: boolean;
    communityUnlinkFailed?: string | undefined;
    left: boolean;
    leaveFailed?: string | undefined;
    chatDeleted: boolean;
    chatDeleteFailed?: string | undefined;
    communityDeactivated?: boolean | undefined;
    communityDeactivateFailed?: string | undefined;
    managementMarkedLeft: boolean;
    managementMarkLeftFailed?: string | undefined;
  }>;
}

export interface ManagedCommunitySubgroupCreationPolicy {
  autoSendInviteV4: boolean;
  infoEditPermission: 'all_members' | 'admins_only';
  sendMessagesPermission: 'all_members' | 'admins_only';
  memberAddPermission: 'all_members' | 'admins_only';
  joinApproval: boolean;
  disappearingMessages: 'off' | '24h' | '7d' | '90d';
  parentGroupCreatePermission: 'everyone' | 'community_admins';
  parentMemberAddPermission: 'everyone' | 'community_admins';
}

export function createPluginCommunityOperations(
  deps: PluginCommunityOperationsDeps
): PluginCommunityOperations {
  const runtimeBindingId = deps.runtimeBindingId ?? deps.config.RUNTIME_BINDING_ID;
  const communityGroupWidForScope = async (scopeId: string): Promise<string | undefined> => {
    const group = await deps.db.groupRegistry.findFirst({
      where: {
        runtimeBindingId,
        communityPolicy: {
          is: {
            enabled: true,
            communityScopeId: scopeId
          }
        }
      },
      select: { chatId: true }
    });
    return group?.chatId;
  };

  const ensureChatArchivePolicyForScope = async (scopeId: string): Promise<ChatArchivePolicy> => {
    const current = await deps.runtimeConfig.chatArchivePolicy(deps.config);
    const scopeIds = uniqueStrings([...(current.scopeIds ?? []), scopeId]);
    const next: ChatArchivePolicy = {
      ...current,
      scopeIds
    };
    return sameStringSet(current.scopeIds ?? [], scopeIds)
      ? current
      : deps.runtimeConfig.setChatArchivePolicy(next);
  };

  return {
    communityGroupWidForScope(scopeId) {
      return communityGroupWidForScope(scopeId);
    },

    async communityAnnouncementGroupWidForScope(scopeId) {
      const communityGroupWid = await communityGroupWidForScope(scopeId);
      if (!communityGroupWid) {
        return undefined;
      }
      const announcementGroup = await deps.db.groupRegistry.findFirst({
        where: {
          runtimeBindingId,
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: {
            is: {
              linkedParentChatId: communityGroupWid,
              isCommunityAnnounce: true
            }
          }
        },
        orderBy: { displayName: 'asc' },
        select: { chatId: true }
      });
      return announcementGroup?.chatId ?? communityGroupWid;
    },

    async communityParentGroupWidForGroup(groupWid) {
      const metadata = await deps.transport.getGroupMetadataSnapshot(groupWid).catch(() => undefined);
      return metadata?.linkedParent && metadata.linkedParent !== groupWid
        ? metadata.linkedParent
        : undefined;
    },

    async isCommunityChildGroup(groupWid) {
      const metadata = await deps.transport.getGroupMetadataSnapshot(groupWid).catch(() => undefined);
      return Boolean(metadata?.linkedParent && metadata.linkedParent !== groupWid && metadata.isCommunity !== true);
    },

    ensureChatArchivePolicyForScope(scopeId) {
      return ensureChatArchivePolicyForScope(scopeId);
    },

    async createGroup(input) {
      const participantWids = await groupCreateParticipantWids(deps.transport, input.participantWids);
      return deps.transport.createGroup(input.title, participantWids, {
        ...(input.parentGroupWid ? { parentGroupId: input.parentGroupWid } : {}),
        ...(input.autoSendInviteV4 !== undefined ? { autoSendInviteV4: input.autoSendInviteV4 } : {}),
        isRestrict: true
      });
    },

    async createManagedCommunitySubgroup(input) {
      const title = input.title.trim();
      if (!title) {
        throw new Error('Subgroup title is required.');
      }
      const parentBotIsAdmin = await createSubgroupStage(
        'checking parent community admin capability',
        () => parentCommunityBotIsAdminForCreate(deps, input.parentCommunityWid)
      );
      if (!parentBotIsAdmin) {
        throw new Error('Bot must be a community admin before creating subgroups.');
      }

      const policy = input.creationPolicy;
      const disappearingSeconds = disappearingMessagesSeconds(policy.disappearingMessages);
      const infoAdminsOnly = policy.infoEditPermission === 'admins_only';
      const messagesAdminsOnly = policy.sendMessagesPermission === 'admins_only';
      const memberAddAdminsOnly = policy.memberAddPermission === 'admins_only';

      await bestEffortParentCommunityPolicyMutation(() =>
        deps.transport.setCommunityGroupCreateEveryoneAllowed(
          input.parentCommunityWid,
          policy.parentGroupCreatePermission === 'everyone'
        )
      );
      await bestEffortParentCommunityPolicyMutation(() =>
        deps.transport.setCommunityMemberAddEveryoneAllowed(
          input.parentCommunityWid,
          policy.parentMemberAddPermission === 'everyone'
        )
      );

      const participantWids = await groupCreateParticipantWids(deps.transport, input.participantWids);
      const childGroupOptions = {
        messageTimer: disappearingSeconds,
        autoSendInviteV4: policy.autoSendInviteV4,
        memberAddMode: memberAddAdminsOnly,
        membershipApprovalMode: policy.joinApproval,
        isRestrict: infoAdminsOnly,
        isAnnounce: messagesAdminsOnly
      };
      let created: CreatedGroup;
      try {
        created = await deps.transport.createGroup(title, participantWids, childGroupOptions);
      } catch (standaloneCreateError) {
        if (participantWids.length !== 1 || isWhatsAppCreateGroupTemporaryBlock(standaloneCreateError)) {
          throw subgroupStageError('creating standalone attendee group', standaloneCreateError);
        }
        created = await createSubgroupStage(
          'creating invite-only fallback group',
          () => deps.transport.createGroup(title, [], childGroupOptions)
        );
      }
      await createSubgroupStage(
        'linking standalone group to parent community',
        () => deps.transport.linkCommunityGroup(created.chatId, input.parentCommunityWid)
      );
      await createSubgroupStage('registering linked community child', () => deps.groups.registerLinkedCommunityChild({
        childChatId: created.chatId,
        parentCommunityChatId: input.parentCommunityWid,
        displayName: created.title,
        scopeId: input.scopeId,
        metadataSource: 'plugin.communitySubgroup.create',
        transport: deps.transport
      }));

      const description = input.description?.trim();
      if (description) {
        await createSubgroupStage(
          'setting subgroup description',
          () => deps.transport.setGroupDescription(created.chatId, description)
        );
      }
      await createSubgroupStage(
        'setting subgroup disappearing messages',
        () => deps.transport.setGroupDisappearingMessages(created.chatId, disappearingSeconds)
      );
      await createSubgroupStage(
        'setting subgroup info permission',
        () => deps.transport.setGroupInfoAdminsOnly(created.chatId, infoAdminsOnly)
      );
      await createSubgroupStage(
        'setting subgroup message permission',
        () => deps.transport.setGroupMessagesAdminsOnly(created.chatId, messagesAdminsOnly)
      );
      await createSubgroupStage(
        'setting subgroup member-add permission',
        () => deps.transport.setGroupAddMembersAdminsOnly(created.chatId, memberAddAdminsOnly)
      );
      await createSubgroupStage(
        'setting subgroup membership approval',
        () => deps.transport.setGroupMembershipApprovalMode(created.chatId, policy.joinApproval)
      );

      const participantCount = await deps.groups.syncCurrentGroupMembers(created.chatId, deps.transport).catch(() => undefined);
      return {
        created,
        ...(participantCount !== undefined ? { participantCount } : {})
      };
    },

    async registerManagedGroup(input) {
      await deps.groups.syncGroupCommunityMetadata(input.chatId, deps.transport, input.displayName);
      await deps.groups.attach(input.scopeId, input.chatId, input.displayName);
    },

    async detachManagedGroup(input) {
      await deps.groups.detach(input.scopeId, input.chatId);
      await deps.groups.markLeft(input.chatId);
    },

    removeParticipant(chatId, participantWid) {
      return deps.transport.removeParticipant(chatId, participantWid);
    },

    leaveGroup(chatId) {
      return deps.transport.leaveGroup(chatId);
    },

    async dismantleManagedGroup(input) {
      const lifecycle = await dismantleManagedGroupWithArchiveReplay({
        config: deps.config,
        runtimeConfig: deps.runtimeConfig,
        chatArchive: deps.chatArchive,
        groups: deps.groups,
        transport: deps.transport,
        scopeId: input.scopeId,
        chatId: input.chatId
      });
      const managementMarkedLeft = lifecycle.managementMarkedLeft ?? false;
      return {
        chatId: input.chatId,
        removedWids: lifecycle.removedParticipantWids,
        failedRemovals: lifecycle.failedParticipantRemovals.map((failure) => ({
          wid: failure.wid,
          reason: failure.message
        })),
        archiveReplay: lifecycle.archiveReplay,
        steps: lifecycle.steps,
        ...(lifecycle.linkedParentChatId ? { linkedParentChatId: lifecycle.linkedParentChatId } : {}),
        communityUnlinked: lifecycle.communityUnlinked,
        ...(lifecycle.communityUnlinkFailed ? { communityUnlinkFailed: lifecycle.communityUnlinkFailed } : {}),
        left: lifecycle.left,
        ...(lifecycle.leaveFailed ? { leaveFailed: lifecycle.leaveFailed } : {}),
        chatDeleted: lifecycle.chatDeleted,
        ...(lifecycle.chatDeleteFailed ? { chatDeleteFailed: lifecycle.chatDeleteFailed } : {}),
        ...(lifecycle.communityDeactivated !== undefined ? { communityDeactivated: lifecycle.communityDeactivated } : {}),
        ...(lifecycle.communityDeactivateFailed ? { communityDeactivateFailed: lifecycle.communityDeactivateFailed } : {}),
        managementMarkedLeft,
        ...(lifecycle.managementMarkLeftFailed ? { managementMarkLeftFailed: lifecycle.managementMarkLeftFailed } : {}),
      };
    }
  };
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort();
}

function sameStringSet(left: string[], right: string[]): boolean {
  const normalizedLeft = uniqueStrings(left);
  const normalizedRight = uniqueStrings(right);
  return normalizedLeft.length === normalizedRight.length &&
    normalizedLeft.every((value, index) => value === normalizedRight[index]);
}

async function groupCreateParticipantWids(
  transport: Pick<TransportAdapter, 'getContactAliases'>,
  participantWids: string[]
): Promise<string[]> {
  const requestedWids = uniqueStrings(participantWids);
  if (requestedWids.length === 0 || requestedWids.every(isPhoneWid)) {
    return requestedWids;
  }
  const getContactAliases = typeof transport.getContactAliases === 'function'
    ? transport.getContactAliases.bind(transport)
    : undefined;
  if (!getContactAliases) {
    return requestedWids;
  }
  const resolvedWids = await Promise.all(requestedWids.map(async (wid) => {
    const aliases = await getContactAliases(wid).catch(() => [wid]);
    return preferredGroupCreateWid([wid, ...aliases]);
  }));
  return uniqueStrings(resolvedWids);
}

function preferredGroupCreateWid(wids: string[]): string {
  const normalized = uniqueStrings(wids);
  return normalized.find(isPhoneWid) ?? normalized.find((wid) => wid.endsWith('@lid')) ?? normalized[0] ?? '';
}

function isPhoneWid(wid: string): boolean {
  return wid.endsWith('@c.us');
}

async function bestEffortParentCommunityPolicyMutation(mutation: () => Promise<void>): Promise<void> {
  try {
    await mutation();
  } catch {
    // Parent community permission updates are policy sync, not a precondition for creating the event group.
  }
}

async function parentCommunityBotIsAdminForCreate(
  deps: Pick<PluginCommunityOperationsDeps, 'groups' | 'transport'>,
  parentCommunityWid: string
): Promise<boolean> {
  try {
    return (await deps.transport.getGroupCapabilities(parentCommunityWid)).botIsAdmin;
  } catch (error) {
    const cached = await deps.groups.getGroupStatus(parentCommunityWid).catch(() => null);
    if (cached?.latestCapability) {
      return cached.latestCapability.botIsAdmin;
    }
    throw error;
  }
}

async function createSubgroupStage<T>(stage: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw subgroupStageError(stage, error);
  }
}

function subgroupStageError(stage: string, error: unknown): Error {
  const message = error instanceof Error ? error.message : String(error);
  return new Error(`Managed community subgroup failed while ${stage}: ${message}`);
}

function isWhatsAppCreateGroupTemporaryBlock(error: unknown): boolean {
  const message = (error instanceof Error ? error.message : String(error)).toLowerCase();
  return message.includes('rate-overlimit') ||
    message.includes('account_reachout_restricted') ||
    /\b429\b/.test(message) ||
    /\b463\b/.test(message);
}

function disappearingMessagesSeconds(value: ManagedCommunitySubgroupCreationPolicy['disappearingMessages']): number {
  switch (value) {
    case '24h':
      return 86_400;
    case '7d':
      return 604_800;
    case '90d':
      return 7_776_000;
    case 'off':
      return 0;
  }
}
