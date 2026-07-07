import type { GroupCapabilities, TransportAdapter } from '../../transport/transportTypes';

export type DeleteGroupForEveryoneStepName =
  | 'listCommunityChildren'
  | 'deleteCommunityChild'
  | 'readMetadata'
  | 'checkCapabilities'
  | 'resolveBotIdentity'
  | 'fetchParticipants'
  | 'removeParticipants'
  | 'unlinkCommunity'
  | 'leaveGroup'
  | 'deleteChat'
  | 'managementCleanup';

export type DeleteGroupForEveryoneStepStatus = 'succeeded' | 'failed' | 'skipped' | 'partial';

export interface DeleteGroupForEveryoneStep {
  name: DeleteGroupForEveryoneStepName;
  status: DeleteGroupForEveryoneStepStatus;
  message?: string | undefined;
  details?: Record<string, unknown> | undefined;
}

export interface DeleteGroupForEveryoneResult {
  chatId: string;
  steps: DeleteGroupForEveryoneStep[];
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
  managementDeleted?: boolean | undefined;
  managementDeleteFailed?: string | undefined;
  childResults?: DeleteGroupForEveryoneResult[] | undefined;
}

export interface DeleteGroupManagementRegistry {
  markLeft(chatId: string): Promise<number | void>;
}

export async function deleteGroupForEveryone(input: {
  transport: TransportAdapter;
  chatId: string;
  deleteChildren?: boolean | undefined;
}): Promise<DeleteGroupForEveryoneResult> {
  const steps: DeleteGroupForEveryoneStep[] = [];
  const childResults: DeleteGroupForEveryoneResult[] = [];
  if (input.deleteChildren) {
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
        const childResult = await deleteGroupForEveryone({
          transport: input.transport,
          chatId: child.chatId,
          deleteChildren: false
        });
        childResults.push(childResult);
        steps.push({
          name: 'deleteCommunityChild',
          status: childResult.steps.some((step) => step.status === 'failed' || step.status === 'partial') ? 'partial' : 'succeeded',
          details: { chatId: child.chatId }
        });
      }
    }
  }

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
  try {
    chatDeleted = await input.transport.deleteChat(input.chatId);
  } catch (error) {
    chatDeleteFailed = errorMessage(error);
  }
  steps.push({
    name: 'deleteChat',
    status: chatDeleted ? 'succeeded' : 'failed',
    ...(chatDeleteFailed ? { message: chatDeleteFailed } : {})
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
    ...(childResults.length ? { childResults } : {})
  };
}

export async function markDeletedGroupsLeftForArchiveLineage(input: {
  groups: DeleteGroupManagementRegistry;
  transport: TransportAdapter;
  result: DeleteGroupForEveryoneResult;
}): Promise<void> {
  const liveGroups = await input.transport.getKnownGroups().catch((error) => {
    appendManagementCleanupFailure(input.result, `Live group listing failed after delete flow: ${errorMessage(error)}`);
    return null;
  });
  if (!liveGroups) {
    return;
  }
  const liveChatIds = new Set(liveGroups.map((group) => group.chatId));
  await markDeletedGroupResultLeftForArchiveLineage(input.groups, input.result, liveChatIds);
}

async function markDeletedGroupResultLeftForArchiveLineage(
  groups: DeleteGroupManagementRegistry,
  result: DeleteGroupForEveryoneResult,
  liveChatIds: Set<string>
): Promise<void> {
  for (const child of result.childResults ?? []) {
    await markDeletedGroupResultLeftForArchiveLineage(groups, child, liveChatIds);
  }
  const absentFromLiveGroups = !liveChatIds.has(result.chatId);
  if (absentFromLiveGroups || result.left) {
    const reason = absentFromLiveGroups && result.chatDeleted
      ? 'deleted WhatsApp chat absent from live discovery'
      : result.left
        ? 'bot left WhatsApp chat after delete flow'
        : 'group absent from live discovery after delete flow';
    try {
      const markedRows = await groups.markLeft(result.chatId);
      const markedLeft = markedRows === undefined || markedRows > 0;
      result.managementDeleted = false;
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
        result.managementDeleteFailed = 'Group was not marked left in management.';
      }
    } catch (error) {
      result.managementDeleted = false;
      result.managementDeleteFailed = errorMessage(error);
      result.steps.push({
        name: 'managementCleanup',
        status: 'failed',
        message: result.managementDeleteFailed,
        details: { reason, absentFromLiveGroups }
      });
    }
    return;
  }
  result.managementDeleted = false;
  result.steps.push({
    name: 'managementCleanup',
    status: 'skipped',
    message: 'Group still appears live and the bot did not leave.'
  });
}

function appendManagementCleanupFailure(result: DeleteGroupForEveryoneResult, message: string): void {
  for (const child of result.childResults ?? []) {
    appendManagementCleanupFailure(child, message);
  }
  result.managementDeleted = false;
  result.managementDeleteFailed = message;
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
): DeleteGroupForEveryoneStepStatus {
  if (failedCount === 0) {
    return 'succeeded';
  }
  return removedCount > 0 ? 'partial' : 'failed';
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
