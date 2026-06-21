import type { PrismaClient } from '@prisma/client';
import type { ChatArchivePolicy } from '../../chatArchive';
import type { RuntimeConfigService } from '../../config/configModel';
import type { AppConfig } from '../../config/runtimeConfig';
import type { GroupManager } from '../../governance/groups/groupManager';
import type { CreatedGroup, TransportAdapter } from '../../transport/transportTypes';

export interface PluginCommunityOperationsDeps {
  db: PrismaClient;
  botInstanceId: string;
  config: AppConfig;
  runtimeConfig: RuntimeConfigService;
  groups: GroupManager;
  transport: TransportAdapter;
}

export interface PluginCommunityOperations {
  communityGroupWidForScope(scopeId: string): Promise<string | undefined>;
  ensureChatArchivePolicyForScope(scopeId: string): Promise<ChatArchivePolicy>;
  createGroup(input: {
    title: string;
    participantWids: string[];
    parentGroupWid?: string | undefined;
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
}

export function createPluginCommunityOperations(
  deps: PluginCommunityOperationsDeps
): PluginCommunityOperations {
  return {
    async communityGroupWidForScope(scopeId) {
      const group = await deps.db.groupRegistry.findFirst({
        where: {
          botInstanceId: deps.botInstanceId,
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
    },

    async ensureChatArchivePolicyForScope(scopeId) {
      const current = await deps.runtimeConfig.chatArchivePolicy(deps.config);
      const scopeIds = uniqueStrings([...(current.scopeIds ?? []), scopeId]);
      const next: ChatArchivePolicy = {
        ...current,
        enabled: true,
        scopeIds
      };
      return current.enabled === true && sameStringSet(current.scopeIds ?? [], scopeIds)
        ? current
        : deps.runtimeConfig.setChatArchivePolicy(next);
    },

    createGroup(input) {
      return deps.transport.createGroup(input.title, input.participantWids, {
        ...(input.parentGroupWid ? { parentGroupId: input.parentGroupWid } : {}),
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
