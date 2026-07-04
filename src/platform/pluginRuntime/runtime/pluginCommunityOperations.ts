import type { PrismaClient } from '@prisma/client';
import { EnrollmentStatus } from '@prisma/client';
import type { ChatArchivePolicy, ChatArchiveReplayResult, ChatArchiveService } from '../../chatArchive';
import type { RuntimeConfigService } from '../../config/configModel';
import type { AppConfig } from '../../config/runtimeConfig';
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
  ensureChatArchivePolicyForScope(scopeId: string): Promise<ChatArchivePolicy>;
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
    linkedParentChatId?: string | undefined;
    communityUnlinked: boolean;
    left: boolean;
    chatDeleted: boolean;
    managementDeleted: boolean;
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
      const metadata = await deps.transport.getGroupMetadataSnapshot(input.chatId);
      const linkedParentChatId = metadata.linkedParent;
      const botWid = await deps.transport.getCurrentBotWid();
      const participants = await deps.transport.getGroupParticipants(input.chatId);
      const removedWids: string[] = [];
      const failedRemovals: Array<{ wid: string; reason: string }> = [];

      for (const participant of participants) {
        if (!participant.wid || participant.wid === botWid) {
          continue;
        }
        try {
          await deps.transport.removeParticipant(input.chatId, participant.wid);
          removedWids.push(participant.wid);
        } catch (error) {
          failedRemovals.push({
            wid: participant.wid,
            reason: error instanceof Error ? error.message : String(error)
          });
        }
      }

      if (failedRemovals.length > 0) {
        return {
          chatId: input.chatId,
          removedWids,
          failedRemovals,
          archiveReplay,
          ...(linkedParentChatId ? { linkedParentChatId } : {}),
          communityUnlinked: false,
          left: false,
          chatDeleted: false,
          managementDeleted: false,
          detached: false
        };
      }

      if (linkedParentChatId) {
        await deps.transport.unlinkCommunityGroup(input.chatId, linkedParentChatId);
      }
      await deps.transport.leaveGroup(input.chatId);
      const chatDeleted = await deps.transport.deleteChat(input.chatId);
      const liveGroups = await deps.groups.discover(deps.transport);
      const stillKnownToTransport = liveGroups.some((group) => group.chatId === input.chatId);
      const managementDeleted = await deps.groups.deleteFromManagement(
        input.chatId,
        stillKnownToTransport
          ? 'bot left WhatsApp chat after delete flow'
          : 'deleted WhatsApp chat absent from live discovery'
      );
      return {
        chatId: input.chatId,
        removedWids,
        failedRemovals,
        archiveReplay,
        ...(linkedParentChatId ? { linkedParentChatId } : {}),
        communityUnlinked: Boolean(linkedParentChatId),
        left: true,
        chatDeleted,
        managementDeleted,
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
