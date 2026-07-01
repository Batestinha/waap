import type { TransportAdapter } from '../../transport/transportTypes';

export interface DeleteGroupForEveryoneResult {
  chatId: string;
  removedParticipantWids: string[];
  failedParticipantRemovals: Array<{ wid: string; message: string }>;
  linkedParentChatId?: string | undefined;
  communityUnlinked: boolean;
  left: boolean;
  chatDeleted: boolean;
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
  const botWid = await input.transport.getCurrentBotWid();
  const participants = await input.transport.getGroupParticipants(input.chatId);
  const removedParticipantWids: string[] = [];
  const failedParticipantRemovals: Array<{ wid: string; message: string }> = [];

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
        message: error instanceof Error ? error.message : String(error)
      });
    }
  }

  let communityUnlinked = false;
  if (linkedParentChatId) {
    await input.transport.unlinkCommunityGroup(input.chatId, linkedParentChatId);
    communityUnlinked = true;
  }

  await input.transport.leaveGroup(input.chatId);
  const chatDeleted = await input.transport.deleteChat(input.chatId);
  return {
    chatId: input.chatId,
    removedParticipantWids,
    failedParticipantRemovals,
    ...(linkedParentChatId ? { linkedParentChatId } : {}),
    communityUnlinked,
    left: true,
    chatDeleted,
    ...(childResults.length ? { childResults } : {})
  };
}
