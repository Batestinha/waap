import type { PrismaClient } from '@prisma/client';
import { EnrollmentStatus } from '@prisma/client';
import type { ChatArchivePolicy, ChatArchiveReplayResult, ChatArchiveService } from '../../chatArchive';
import type { RuntimeConfigService } from '../../config/configModel';
import type { AppConfig } from '../../config/runtimeConfig';
import { deleteGroupForEveryone, type DeleteGroupForEveryoneResult } from '../../governance/groups/groupLifecycle';
import type { GroupManager } from '../../governance/groups/groupManager';
import type { CreatedGroup, TransportAdapter } from '../../transport/transportTypes';

export interface PluginCommunityOperationsDeps {
  db: PrismaClient;
  botProfileId: string;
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
    autoSendInviteV4?: boolean | undefined;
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
  deleteGroupForAllMembers(input: {
    scopeId: string;
    chatId: string;
    reason?: string | undefined;
  }): Promise<{
    chatId: string;
    removedWids: string[];
    failedRemovals: Array<{ wid: string; reason: string }>;
    archiveReplay: ChatArchiveReplayResult;
    steps: DeleteGroupForEveryoneResult['steps'];
    linkedParentChatId?: string | undefined;
    communityUnlinked: boolean;
    communityUnlinkFailed?: string | undefined;
    left: boolean;
    leaveFailed?: string | undefined;
    chatDeleted: boolean;
    chatDeleteFailed?: string | undefined;
    managementDeleted: boolean;
    managementDeleteFailed?: string | undefined;
    detached: boolean;
  }>;
}

const DELETION_ARCHIVE_REPLAY_LIMIT = 500;
const DELETION_ARCHIVE_REPLAY_LOOKBACK_MS = 24 * 60 * 60 * 1000;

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

    createGroup(input) {
      return deps.transport.createGroup(input.title, input.participantWids, {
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
      const parentCapabilities = await deps.transport.getGroupCapabilities(input.parentCommunityWid);
      if (!parentCapabilities.botIsAdmin) {
        throw new Error('Bot must be a community admin before creating subgroups.');
      }

      await deps.transport.setCommunityGroupAddEveryoneAllowed(input.parentCommunityWid, false);
      await deps.transport.setGroupAddMembersAdminsOnly(input.parentCommunityWid, false);

      const created = await deps.transport.createGroup(title, uniqueStrings(input.participantWids), {
        parentGroupId: input.parentCommunityWid,
        messageTimer: 0,
        autoSendInviteV4: input.autoSendInviteV4 ?? true,
        memberAddMode: false,
        membershipApprovalMode: false,
        isRestrict: true,
        isAnnounce: false
      });

      const description = input.description?.trim();
      if (description) {
        await deps.transport.setGroupDescription(created.chatId, description);
      }
      await deps.transport.setGroupDisappearingMessages(created.chatId, 0);
      await deps.transport.setGroupInfoAdminsOnly(created.chatId, true);
      await deps.transport.setGroupMessagesAdminsOnly(created.chatId, false);
      await deps.transport.setGroupAddMembersAdminsOnly(created.chatId, false);
      await deps.transport.setGroupMembershipApprovalMode(created.chatId, false);

      await deps.groups.syncGroupCommunityMetadata(created.chatId, deps.transport, created.title);
      await deps.groups.attach(input.scopeId, created.chatId, created.title);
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

    async deleteGroupForAllMembers(input) {
      const archivePolicy = await ensureChatArchivePolicyForScope(input.scopeId);
      const now = new Date();
      const archiveReplay = await deps.chatArchive.replayChatHistoryIfEligible(
        deps.transport,
        input.chatId,
        archivePolicy,
        {
          since: new Date(now.getTime() - DELETION_ARCHIVE_REPLAY_LOOKBACK_MS),
          until: now,
          limit: DELETION_ARCHIVE_REPLAY_LIMIT
        }
      );
      const lifecycle = await deleteGroupForEveryone({
        transport: deps.transport,
        chatId: input.chatId
      });
      const liveGroups = await deps.groups.discover(deps.transport).catch((error) => {
        const message = `Live discovery failed after delete flow: ${errorMessage(error)}`;
        lifecycle.managementDeleted = false;
        lifecycle.managementDeleteFailed = message;
        lifecycle.steps.push({ name: 'managementCleanup', status: 'failed', message });
        return null;
      });
      const stillKnownToTransport = liveGroups?.some((group) => group.chatId === input.chatId) ?? true;
      let managementDeleted = false;
      if (liveGroups) {
        const managementReason = stillKnownToTransport
          ? 'bot left WhatsApp chat after delete flow'
          : 'deleted WhatsApp chat absent from live discovery';
        try {
          managementDeleted = await deps.groups.deleteFromManagement(input.chatId, managementReason);
          lifecycle.managementDeleted = managementDeleted;
          if (!managementDeleted) {
            lifecycle.managementDeleteFailed = 'Group was not removed from management.';
          }
          lifecycle.steps.push({
            name: 'managementCleanup',
            status: managementDeleted ? 'succeeded' : 'failed',
            details: {
              stillKnownToTransport,
              reason: managementReason
            },
            ...(managementDeleted ? {} : { message: 'Group was not removed from management.' })
          });
        } catch (error) {
          lifecycle.managementDeleted = false;
          lifecycle.managementDeleteFailed = errorMessage(error);
          lifecycle.steps.push({
            name: 'managementCleanup',
            status: 'failed',
            message: lifecycle.managementDeleteFailed,
            details: {
              stillKnownToTransport,
              reason: managementReason
            }
          });
        }
      }
      return {
        chatId: input.chatId,
        removedWids: lifecycle.removedParticipantWids,
        failedRemovals: lifecycle.failedParticipantRemovals.map((failure) => ({
          wid: failure.wid,
          reason: failure.message
        })),
        archiveReplay,
        steps: lifecycle.steps,
        ...(lifecycle.linkedParentChatId ? { linkedParentChatId: lifecycle.linkedParentChatId } : {}),
        communityUnlinked: lifecycle.communityUnlinked,
        ...(lifecycle.communityUnlinkFailed ? { communityUnlinkFailed: lifecycle.communityUnlinkFailed } : {}),
        left: lifecycle.left,
        ...(lifecycle.leaveFailed ? { leaveFailed: lifecycle.leaveFailed } : {}),
        chatDeleted: lifecycle.chatDeleted,
        ...(lifecycle.chatDeleteFailed ? { chatDeleteFailed: lifecycle.chatDeleteFailed } : {}),
        managementDeleted,
        ...(lifecycle.managementDeleteFailed ? { managementDeleteFailed: lifecycle.managementDeleteFailed } : {}),
        detached: managementDeleted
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
