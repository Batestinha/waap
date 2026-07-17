import type { ChatArchivePolicy, ChatArchiveReplayResult, ChatArchiveService } from '../../chatArchive';
import type { RuntimeConfigService } from '../../config/configModel';
import type { AppConfig } from '../../config/runtimeConfig';
import type { TransportAdapter } from '../../transport/transportTypes';
import {
  decommissionManagedGroup,
  markDecommissionedGroupsLeftForArchiveLineage,
  type DecommissionGroupManagementRegistry,
  type DecommissionManagedGroupResult
} from './groupLifecycle';

export const DECOMMISSION_ARCHIVE_REPLAY_LIMIT = 500;
export const DECOMMISSION_ARCHIVE_REPLAY_LOOKBACK_MS = 24 * 60 * 60 * 1000;

export interface DecommissionManagedGroupWithArchiveReplayResult extends DecommissionManagedGroupResult {
  archiveReplay: ChatArchiveReplayResult;
  childResults?: DecommissionManagedGroupWithArchiveReplayResult[] | undefined;
}

export async function decommissionManagedGroupWithArchiveReplay(input: {
  config: Pick<AppConfig, 'CHAT_ARCHIVE_RETENTION_DAYS'>;
  runtimeConfig: RuntimeConfigService;
  chatArchive: ChatArchiveService;
  groups: DecommissionGroupManagementRegistry;
  transport: TransportAdapter;
  chatId: string;
  scopeId?: string | undefined;
  decommissionChildren?: boolean | undefined;
}): Promise<DecommissionManagedGroupWithArchiveReplayResult> {
  const archivePolicy = input.scopeId
    ? await ensureChatArchivePolicyForScope(input.runtimeConfig, input.config, input.scopeId)
    : await input.runtimeConfig.chatArchivePolicy(input.config);
  const archiveReplays = new Map<string, ChatArchiveReplayResult>();
  const replayBeforeMutation = async (chatId: string): Promise<void> => {
    const now = new Date();
    const replay = await input.chatArchive.replayChatHistoryIfEligible(
      input.transport,
      chatId,
      archivePolicy,
      {
        since: new Date(now.getTime() - DECOMMISSION_ARCHIVE_REPLAY_LOOKBACK_MS),
        until: now,
        limit: DECOMMISSION_ARCHIVE_REPLAY_LIMIT
      }
    );
    archiveReplays.set(chatId, replay);
  };

  const lifecycle = await decommissionManagedGroup({
    transport: input.transport,
    chatId: input.chatId,
    ...(input.decommissionChildren !== undefined ? { decommissionChildren: input.decommissionChildren } : {}),
    beforeGroupDecommission: replayBeforeMutation
  });
  await markDecommissionedGroupsLeftForArchiveLineage({
    groups: input.groups,
    transport: input.transport,
    result: lifecycle
  });
  return attachArchiveReplays(lifecycle, archiveReplays);
}

async function ensureChatArchivePolicyForScope(
  runtimeConfig: RuntimeConfigService,
  config: Pick<AppConfig, 'CHAT_ARCHIVE_RETENTION_DAYS'>,
  scopeId: string
): Promise<ChatArchivePolicy> {
  const current = await runtimeConfig.chatArchivePolicy(config);
  const scopeIds = uniqueStrings([...(current.scopeIds ?? []), scopeId]);
  const next: ChatArchivePolicy = {
    ...current,
    scopeIds
  };
  return sameStringSet(current.scopeIds ?? [], scopeIds)
    ? current
    : runtimeConfig.setChatArchivePolicy(next);
}

function attachArchiveReplays(
  result: DecommissionManagedGroupResult,
  archiveReplays: Map<string, ChatArchiveReplayResult>
): DecommissionManagedGroupWithArchiveReplayResult {
  const archiveReplay = archiveReplays.get(result.chatId);
  if (!archiveReplay) {
    throw new Error(`Archive replay did not run before decommissioning ${result.chatId}.`);
  }
  const childResults = result.childResults?.map((child) => attachArchiveReplays(child, archiveReplays));
  const { childResults: _originalChildResults, ...rest } = result;
  return {
    ...rest,
    archiveReplay,
    ...(childResults?.length ? { childResults } : {})
  };
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function sameStringSet(left: string[], right: string[]): boolean {
  if (left.length !== right.length) {
    return false;
  }
  const rightSet = new Set(right);
  return left.every((value) => rightSet.has(value));
}
