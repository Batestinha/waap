import { describe, expect, it } from 'vitest';
import { deleteGroupForEveryone } from '../../../src/platform/governance/groups/groupLifecycle';
import { MockTransportAdapter, type GroupCapabilities } from '../../../src/platform/transport/transportTypes';

describe('deleteGroupForEveryone', () => {
  it('leaves the group and deletes the chat from the bot client', async () => {
    const transport = new MockTransportAdapter('bot@mock', [
      { chatId: 'group@g.us', displayName: 'Managed Group' }
    ]);

    await expect(deleteGroupForEveryone({
      transport,
      chatId: 'group@g.us'
    })).resolves.toMatchObject({
      chatId: 'group@g.us',
      left: true,
      chatDeleted: true
    });

    expect(transport.sentMessages.map((entry) => entry.kind)).toEqual([
      'leaveGroup',
      'deleteChat'
    ]);
    await expect(transport.getKnownGroups()).resolves.toEqual([]);
  });

  it('deletes a transport-visible left group from the bot client', async () => {
    const transport = new MockTransportAdapter(
      'bot@mock',
      [{ chatId: 'left-group@g.us', displayName: 'Left Group' }],
      [],
      {},
      {},
      {},
      capabilities({
        botIsMember: false,
        botIsAdmin: false,
        canSend: false,
        canChangeInfo: false,
        canAddMembers: false,
        canRemoveMembers: false,
        canPromoteDemote: false,
        canDeleteMessages: false,
        canApproveMembers: false,
        canManageInvite: false,
        canSetSubject: false,
        canSetDescription: false
      })
    );

    await expect(deleteGroupForEveryone({
      transport,
      chatId: 'left-group@g.us'
    })).resolves.toMatchObject({
      chatId: 'left-group@g.us',
      participantRemovalSkippedReason: 'Bot cannot remove group members.',
      left: true,
      chatDeleted: true
    });

    expect(transport.sentMessages.map((entry) => entry.kind)).toEqual(['deleteChat']);
    await expect(transport.getKnownGroups()).resolves.toEqual([]);
  });

  it('continues to delete the chat when leaving fails', async () => {
    class LeaveFailsTransport extends MockTransportAdapter {
      override async leaveGroup(chatId: string): Promise<void> {
        await super.leaveGroup(chatId);
        throw new Error('already left');
      }
    }
    const transport = new LeaveFailsTransport('bot@mock', [
      { chatId: 'stale-left-group@g.us', displayName: 'Stale Left Group' }
    ]);

    await expect(deleteGroupForEveryone({
      transport,
      chatId: 'stale-left-group@g.us'
    })).resolves.toMatchObject({
      chatId: 'stale-left-group@g.us',
      leaveFailed: 'already left',
      left: false,
      chatDeleted: true
    });

    expect(transport.sentMessages.map((entry) => entry.kind)).toEqual([
      'leaveGroup',
      'deleteChat'
    ]);
    await expect(transport.getKnownGroups()).resolves.toEqual([]);
  });
});

function capabilities(overrides: Partial<GroupCapabilities> = {}): GroupCapabilities {
  return {
    botIsMember: true,
    botIsAdmin: true,
    botIsSuperAdmin: false,
    canSend: true,
    canChangeInfo: true,
    canAddMembers: true,
    canRemoveMembers: true,
    canPromoteDemote: true,
    canDeleteMessages: true,
    canApproveMembers: true,
    canManageInvite: true,
    canSetSubject: true,
    canSetDescription: true,
    ...overrides
  };
}
