import type { GroupCapabilities, TransportAdapter } from '../../transport/transportTypes';

export interface DeleteGroupForEveryoneResult {
  chatId: string;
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
  childResults?: DeleteGroupForEveryoneResult[] | undefined;
}

export async function deleteGroupForEveryone(input: {
  transport: TransportAdapter;
  chatId: string;
  deleteChildren?: boolean | undefined;
}): Promise<DeleteGroupForEveryoneResult> {
  const childResults: DeleteGroupForEveryoneResult[] = [];
  if (input.deleteChildren) {
    const children = await input.transport.getCommunityLinkedGroups(input.chatId).catch(() => []);
    for (const child of children) {
      if (child.chatId && child.chatId !== input.chatId) {
        childResults.push(await deleteGroupForEveryone({
          transport: input.transport,
          chatId: child.chatId,
          deleteChildren: false
        }));
      }
    }
  }

  const metadata = await input.transport.getGroupMetadataSnapshot(input.chatId).catch(() => null);
  const linkedParentChatId = metadata?.linkedParent && metadata.linkedParent !== input.chatId
    ? metadata.linkedParent
    : undefined;
  let capabilityCheckFailed: string | undefined;
  const capabilities = await input.transport.getGroupCapabilities(input.chatId).catch((error) => {
    capabilityCheckFailed = errorMessage(error);
    return null;
  });
  let botWidLookupFailed: string | undefined;
  const botWid = await input.transport.getCurrentBotWid().catch((error) => {
    botWidLookupFailed = errorMessage(error);
    return null;
  });
  let participantFetchFailed: string | undefined;
  let participantRemovalSkippedReason: string | undefined;
  const removedParticipantWids: string[] = [];
  const failedParticipantRemovals: Array<{ wid: string; message: string }> = [];
  const canAttemptParticipantRemoval = canRemoveParticipants(capabilities);

  if (!canAttemptParticipantRemoval) {
    participantRemovalSkippedReason = 'Bot cannot remove group members.';
  } else if (!botWid) {
    participantRemovalSkippedReason = 'Bot identity could not be resolved.';
  } else {
    const participants = await input.transport.getGroupParticipants(input.chatId).catch((error) => {
      participantFetchFailed = errorMessage(error);
      return [];
    });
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
  }

  let left = capabilities?.botIsMember === false;
  let leaveFailed: string | undefined;
  if (!left) {
    try {
      await input.transport.leaveGroup(input.chatId);
      left = true;
    } catch (error) {
      leaveFailed = errorMessage(error);
    }
  }
  let chatDeleted = false;
  let chatDeleteFailed: string | undefined;
  try {
    chatDeleted = await input.transport.deleteChat(input.chatId);
  } catch (error) {
    chatDeleteFailed = errorMessage(error);
  }
  return {
    chatId: input.chatId,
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

function canRemoveParticipants(capabilities: GroupCapabilities | null): boolean {
  return capabilities === null || (capabilities.botIsMember !== false && capabilities.canRemoveMembers !== false);
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
