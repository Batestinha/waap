import type { GroupCapabilities, TransportAdapter } from '../../transport/transportTypes';

export type DecommissionManagedGroupStepName =
  | 'listCommunityChildren'
  | 'decommissionCommunityChild'
  | 'readMetadata'
  | 'checkCapabilities'
  | 'resolveBotIdentity'
  | 'fetchParticipants'
  | 'removeParticipants'
  | 'unlinkCommunity'
  | 'leaveGroup'
  | 'deleteChat'
  | 'managementCleanup';

export type DecommissionManagedGroupStepStatus = 'succeeded' | 'failed' | 'skipped' | 'partial';

export interface DecommissionManagedGroupStep {
  name: DecommissionManagedGroupStepName;
  status: DecommissionManagedGroupStepStatus;
  message?: string | undefined;
  details?: Record<string, unknown> | undefined;
}

export interface DecommissionManagedGroupResult {
  chatId: string;
  steps: DecommissionManagedGroupStep[];
  removedParticipantWids: string[];
  failedParticipantRemovals: Array<{ wid: string; message: string }>;
  capabilityCheckFailed?: string | undefined;
  botWidLookupFailed?: string | undefined;
  participantFetchFailed?: string | undefined;
  participantRemovalSkippedReason?: string | undefined;
  linkedParentChatId?: string | undefined;
  communityUnlinked: boolean;
  communityUnlinkFailed?: string | undefined;
  left: boolean;
  leaveFailed?: string | undefined;
  chatDeleted: boolean;
  chatDeleteFailed?: string | undefined;
  chatDeleteSkippedReason?: string | undefined;
  managementMarkedLeft?: boolean | undefined;
  managementMarkLeftFailed?: string | undefined;
  childResults?: DecommissionManagedGroupResult[] | undefined;
}

export interface DecommissionGroupManagementRegistry {
  markLeft(chatId: string): Promise<number | void>;
}

export async function decommissionManagedGroup(input: {
  transport: TransportAdapter;
  chatId: string;
  decommissionChildren?: boolean | undefined;
  beforeGroupDecommission?: ((chatId: string) => Promise<void>) | undefined;
}): Promise<DecommissionManagedGroupResult> {
  const steps: DecommissionManagedGroupStep[] = [];
  const childResults: DecommissionManagedGroupResult[] = [];
  if (input.decommissionChildren) {
    const children = await input.transport.getCommunityLinkedGroups(input.chatId).then((linkedGroups) => {
      steps.push({
        name: 'listCommunityChildren',
        status: 'succeeded',
        details: { count: linkedGroups.length }
      });
      return linkedGroups;
    }).catch((error) => {
      steps.push({
        name: 'listCommunityChildren',
        status: 'failed',
        message: errorMessage(error)
      });
      return [];
    });
    for (const child of children) {
      if (child.chatId && child.chatId !== input.chatId) {
        const childResult = await decommissionManagedGroup({
          transport: input.transport,
          chatId: child.chatId,
          decommissionChildren: false,
          ...(input.beforeGroupDecommission ? { beforeGroupDecommission: input.beforeGroupDecommission } : {})
        });
        childResults.push(childResult);
        steps.push({
          name: 'decommissionCommunityChild',
          status: childResult.steps.some((step) => step.status === 'failed' || step.status === 'partial') ? 'partial' : 'succeeded',
          details: { chatId: child.chatId }
        });
      }
    }
  }

  await input.beforeGroupDecommission?.(input.chatId);

  const metadata = await input.transport.getGroupMetadataSnapshot(input.chatId).then((snapshot) => {
    steps.push({ name: 'readMetadata', status: 'succeeded', details: { source: snapshot.source } });
    return snapshot;
  }).catch((error) => {
    steps.push({ name: 'readMetadata', status: 'failed', message: errorMessage(error) });
    return null;
  });
  const linkedParentChatId = metadata?.linkedParent && metadata.linkedParent !== input.chatId
    ? metadata.linkedParent
    : undefined;
  let capabilityCheckFailed: string | undefined;
  const capabilities = await input.transport.getGroupCapabilities(input.chatId).then((snapshot) => {
    steps.push({ name: 'checkCapabilities', status: 'succeeded' });
    return snapshot;
  }).catch((error) => {
    capabilityCheckFailed = errorMessage(error);
    steps.push({ name: 'checkCapabilities', status: 'failed', message: capabilityCheckFailed });
    return null;
  });
  let botWidLookupFailed: string | undefined;
  const botWid = await input.transport.getCurrentBotWid().then((wid) => {
    if (!wid) {
      steps.push({ name: 'resolveBotIdentity', status: 'failed', message: 'Bot identity could not be resolved.' });
      return null;
    }
    steps.push({ name: 'resolveBotIdentity', status: 'succeeded' });
    return wid;
  }).catch((error) => {
    botWidLookupFailed = errorMessage(error);
    steps.push({ name: 'resolveBotIdentity', status: 'failed', message: botWidLookupFailed });
    return null;
  });
  let participantFetchFailed: string | undefined;
  let participantRemovalSkippedReason: string | undefined;
  const removedParticipantWids: string[] = [];
  const failedParticipantRemovals: Array<{ wid: string; message: string }> = [];
  const canAttemptParticipantRemoval = canRemoveParticipants(capabilities);

  if (!canAttemptParticipantRemoval) {
    participantRemovalSkippedReason = 'Bot cannot remove group members.';
    steps.push({ name: 'removeParticipants', status: 'skipped', message: participantRemovalSkippedReason });
  } else if (!botWid) {
    participantRemovalSkippedReason = 'Bot identity could not be resolved.';
    steps.push({ name: 'removeParticipants', status: 'skipped', message: participantRemovalSkippedReason });
  } else {
    const participants = await input.transport.getGroupParticipants(input.chatId).catch((error) => {
      participantFetchFailed = errorMessage(error);
      steps.push({ name: 'fetchParticipants', status: 'failed', message: participantFetchFailed });
      return [];
    });
    if (!participantFetchFailed) {
      steps.push({ name: 'fetchParticipants', status: 'succeeded', details: { count: participants.length } });
    }
    if (participantFetchFailed) {
      steps.push({ name: 'removeParticipants', status: 'skipped', message: 'Participant fetch failed.' });
    } else {
      for (const participant of participants) {
        if (!participant.wid || participant.wid === botWid) {
          continue;
        }
        try {
          await input.transport.removeParticipant(input.chatId, participant.wid);
          removedParticipantWids.push(participant.wid);
        } catch (error) {
          failedParticipantRemovals.push({
            wid: participant.wid,
            message: errorMessage(error)
          });
        }
      }
      steps.push({
        name: 'removeParticipants',
        status: participantRemovalStatus(removedParticipantWids.length, failedParticipantRemovals.length),
        details: {
          removedCount: removedParticipantWids.length,
          failedCount: failedParticipantRemovals.length
        },
        ...(failedParticipantRemovals.length
          ? { message: `${failedParticipantRemovals.length} participant removal(s) failed.` }
          : {})
      });
    }
  }

  let communityUnlinked = false;
  let communityUnlinkFailed: string | undefined;
  if (linkedParentChatId) {
    try {
      await input.transport.unlinkCommunityGroup(input.chatId, linkedParentChatId);
      communityUnlinked = true;
    } catch (error) {
      communityUnlinkFailed = errorMessage(error);
    }
    steps.push({
      name: 'unlinkCommunity',
      status: communityUnlinked ? 'succeeded' : 'failed',
      ...(communityUnlinkFailed ? { message: communityUnlinkFailed } : {}),
      details: { parentCommunityChatId: linkedParentChatId }
    });
  } else {
    steps.push({ name: 'unlinkCommunity', status: 'skipped', message: 'Group is not linked to a parent community.' });
  }

  let left = capabilities?.botIsMember === false;
  let leaveFailed: string | undefined;
  if (left) {
    steps.push({ name: 'leaveGroup', status: 'skipped', message: 'Bot is already not a group member.' });
  } else {
    try {
      await input.transport.leaveGroup(input.chatId);
      left = true;
    } catch (error) {
      leaveFailed = errorMessage(error);
    }
    steps.push({
      name: 'leaveGroup',
      status: left ? 'succeeded' : 'failed',
      ...(leaveFailed ? { message: leaveFailed } : {})
    });
  }
  let chatDeleted = false;
  let chatDeleteFailed: string | undefined;
  let chatDeleteSkippedReason: string | undefined;
  try {
    chatDeleted = await input.transport.deleteChat(input.chatId);
  } catch (error) {
    if (isUnsupportedTransportMethodError(error, 'deleteChat')) {
      chatDeleteSkippedReason = errorMessage(error);
    } else {
      chatDeleteFailed = errorMessage(error);
    }
  }
  steps.push({
    name: 'deleteChat',
    status: chatDeleted ? 'succeeded' : chatDeleteSkippedReason ? 'skipped' : 'failed',
    ...(chatDeleteSkippedReason || chatDeleteFailed ? { message: chatDeleteSkippedReason ?? chatDeleteFailed } : {})
  });
  return {
    chatId: input.chatId,
    steps,
    removedParticipantWids,
    failedParticipantRemovals,
    ...(capabilityCheckFailed ? { capabilityCheckFailed } : {}),
    ...(botWidLookupFailed ? { botWidLookupFailed } : {}),
    ...(participantFetchFailed ? { participantFetchFailed } : {}),
    ...(participantRemovalSkippedReason ? { participantRemovalSkippedReason } : {}),
    ...(linkedParentChatId ? { linkedParentChatId } : {}),
    communityUnlinked,
    ...(communityUnlinkFailed ? { communityUnlinkFailed } : {}),
    left,
    ...(leaveFailed ? { leaveFailed } : {}),
    chatDeleted,
    ...(chatDeleteFailed ? { chatDeleteFailed } : {}),
    ...(chatDeleteSkippedReason ? { chatDeleteSkippedReason } : {}),
    ...(childResults.length ? { childResults } : {})
  };
}

export async function markDecommissionedGroupsLeftForArchiveLineage(input: {
  groups: DecommissionGroupManagementRegistry;
  transport: TransportAdapter;
  result: DecommissionManagedGroupResult;
}): Promise<void> {
  const liveGroups = await input.transport.getKnownGroups().catch((error) => {
    appendManagementCleanupFailure(input.result, `Live group listing failed after decommission flow: ${errorMessage(error)}`);
    return null;
  });
  if (!liveGroups) {
    return;
  }
  const liveChatIds = new Set(liveGroups.map((group) => group.chatId));
  await markDecommissionedGroupResultLeftForArchiveLineage(input.groups, input.result, liveChatIds);
}

async function markDecommissionedGroupResultLeftForArchiveLineage(
  groups: DecommissionGroupManagementRegistry,
  result: DecommissionManagedGroupResult,
  liveChatIds: Set<string>
): Promise<void> {
  for (const child of result.childResults ?? []) {
    await markDecommissionedGroupResultLeftForArchiveLineage(groups, child, liveChatIds);
  }
  const absentFromLiveGroups = !liveChatIds.has(result.chatId);
  if (absentFromLiveGroups || result.left) {
    const reason = absentFromLiveGroups && result.chatDeleted
      ? 'WhatsApp chat absent from live discovery after decommission'
      : result.left
        ? 'bot left WhatsApp chat after decommission flow'
        : 'group absent from live discovery after decommission flow';
    try {
      const markedRows = await groups.markLeft(result.chatId);
      const markedLeft = markedRows === undefined || markedRows > 0;
      result.managementMarkedLeft = markedLeft;
      result.steps.push({
        name: 'managementCleanup',
        status: markedLeft ? 'succeeded' : 'failed',
        message: markedLeft
          ? 'Group marked left; retained management metadata for archive lineage.'
          : 'Group was not marked left in management.',
        details: {
          reason,
          absentFromLiveGroups,
          retainedForArchiveLineage: markedLeft,
          ...(markedRows !== undefined ? { markedRows } : {})
        }
      });
      if (!markedLeft) {
        result.managementMarkLeftFailed = 'Group was not marked left in management.';
      }
    } catch (error) {
      result.managementMarkedLeft = false;
      result.managementMarkLeftFailed = errorMessage(error);
      result.steps.push({
        name: 'managementCleanup',
        status: 'failed',
        message: result.managementMarkLeftFailed,
        details: { reason, absentFromLiveGroups }
      });
    }
    return;
  }
  result.managementMarkedLeft = false;
  result.steps.push({
    name: 'managementCleanup',
    status: 'skipped',
    message: 'Group still appears live and the bot did not leave.'
  });
}

function appendManagementCleanupFailure(result: DecommissionManagedGroupResult, message: string): void {
  for (const child of result.childResults ?? []) {
    appendManagementCleanupFailure(child, message);
  }
  result.managementMarkedLeft = false;
  result.managementMarkLeftFailed = message;
  result.steps.push({
    name: 'managementCleanup',
    status: 'failed',
    message
  });
}

function canRemoveParticipants(capabilities: GroupCapabilities | null): boolean {
  return capabilities === null || (capabilities.botIsMember !== false && capabilities.canRemoveMembers !== false);
}

function participantRemovalStatus(
  removedCount: number,
  failedCount: number
): DecommissionManagedGroupStepStatus {
  if (failedCount === 0) {
    return 'succeeded';
  }
  return removedCount > 0 ? 'partial' : 'failed';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isUnsupportedTransportMethodError(error: unknown, methodName: string): boolean {
  if (error && typeof error === 'object') {
    const record = error as { name?: unknown; methodName?: unknown };
    if (record.name === 'TransportCapabilityError' && record.methodName === methodName) {
      return true;
    }
  }
  const message = errorMessage(error);
  return message === `No configured WhatsApp transport provider supports ${methodName}.` ||
    message === `Whatsmeow RPC transport does not support ${methodName} yet.`;
}
