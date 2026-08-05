import type { ChatArchivePolicy, ChatArchiveReplayResult, ChatArchiveService } from '../../chatArchive';
import type { RuntimeConfigService } from '../../config/configModel';
import type { AppConfig } from '../../config/runtimeConfig';
import type { TransportAdapter } from '../../transport/transportTypes';
import type { IdentityAddressService } from '../../identity/identityAddressService';
import {
  dismantleCommunity,
  dismantleManagedGroup,
  markDismantledGroupsLeftForArchiveLineage,
  type DismantleGroupManagementRegistry,
  type DismantleManagedGroupResult
} from './groupLifecycle';

export const DISMANTLE_ARCHIVE_REPLAY_LIMIT = 500;
export const DISMANTLE_ARCHIVE_REPLAY_LOOKBACK_MS = 24 * 60 * 60 * 1000;

export interface DismantleManagedGroupWithArchiveReplayResult extends DismantleManagedGroupResult {
  archiveReplay: ChatArchiveReplayResult;
  childResults?: DismantleManagedGroupWithArchiveReplayResult[] | undefined;
}

export async function dismantleManagedGroupWithArchiveReplay(input: {
  config: Pick<AppConfig, 'CHAT_ARCHIVE_RETENTION_DAYS'>;
  runtimeConfig: RuntimeConfigService;
  chatArchive: ChatArchiveService;
  groups: DismantleGroupManagementRegistry;
  transport: TransportAdapter;
  identityAddresses: Pick<IdentityAddressService, 'resolveStableIdentity'>;
  chatId: string;
  scopeId?: string | undefined;
}): Promise<DismantleManagedGroupWithArchiveReplayResult> {
  const { archiveReplays, replayBeforeMutation } = await replayContext(input);

  const lifecycle = await dismantleManagedGroup({
    transport: input.transport,
    identityAddresses: input.identityAddresses,
    chatId: input.chatId,
    beforeGroupDismantle: replayBeforeMutation
  });
  await markDismantledGroupsLeftForArchiveLineage({
    groups: input.groups,
    transport: input.transport,
    result: lifecycle
  });
  return attachArchiveReplays(lifecycle, archiveReplays);
}

export async function dismantleCommunityWithArchiveReplay(input: {
  config: Pick<AppConfig, 'CHAT_ARCHIVE_RETENTION_DAYS'>;
  runtimeConfig: RuntimeConfigService;
  chatArchive: ChatArchiveService;
  groups: DismantleGroupManagementRegistry;
  transport: TransportAdapter;
  identityAddresses: Pick<IdentityAddressService, 'resolveStableIdentity'>;
  chatId: string;
  scopeId?: string | undefined;
}): Promise<DismantleManagedGroupWithArchiveReplayResult> {
  const { archiveReplays, replayBeforeMutation } = await replayContext(input);

  const lifecycle = await dismantleCommunity({
    transport: input.transport,
    identityAddresses: input.identityAddresses,
    chatId: input.chatId,
    beforeGroupDismantle: replayBeforeMutation
  });
  await markDismantledGroupsLeftForArchiveLineage({
    groups: input.groups,
    transport: input.transport,
    result: lifecycle
  });
  return attachArchiveReplays(lifecycle, archiveReplays);
}

async function replayContext(input: {
  config: Pick<AppConfig, 'CHAT_ARCHIVE_RETENTION_DAYS'>;
  runtimeConfig: RuntimeConfigService;
  chatArchive: ChatArchiveService;
  transport: TransportAdapter;
  scopeId?: string | undefined;
}): Promise<{
  archiveReplays: Map<string, ChatArchiveReplayResult>;
  replayBeforeMutation(chatId: string): Promise<void>;
}> {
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
        since: new Date(now.getTime() - DISMANTLE_ARCHIVE_REPLAY_LOOKBACK_MS),
        until: now,
        limit: DISMANTLE_ARCHIVE_REPLAY_LIMIT
      }
    );
    archiveReplays.set(chatId, replay);
  };
  return { archiveReplays, replayBeforeMutation };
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
  result: DismantleManagedGroupResult,
  archiveReplays: Map<string, ChatArchiveReplayResult>
): DismantleManagedGroupWithArchiveReplayResult {
  const archiveReplay = archiveReplays.get(result.chatId) ??
    (result.alreadyAbsent ? zeroWorkArchiveReplay(result.chatId) : undefined);
  if (!archiveReplay) {
    throw new Error(`Archive replay did not run before dismantling ${result.chatId}.`);
  }
  const childResults = result.childResults?.map((child) => attachArchiveReplays(child, archiveReplays));
  const { childResults: _originalChildResults, ...rest } = result;
  return {
    ...rest,
    archiveReplay,
    ...(childResults?.length ? { childResults } : {})
  };
}

function zeroWorkArchiveReplay(chatId: string): ChatArchiveReplayResult {
  return {
    chatId,
    notRunReason: 'group_not_found',
    fetched: 0,
    considered: 0,
    archived: 0,
    skipped: 0,
    skippedReasons: {}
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
