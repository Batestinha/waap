import { describe, expect, it } from 'vitest';
import { decommissionManagedGroup, markDecommissionedGroupsLeftForArchiveLineage } from '../../../src/platform/governance/groups/groupLifecycle';
import { MockTransportAdapter, type GroupCapabilities } from '../../../src/platform/transport/transportTypes';

describe('decommissionManagedGroup', () => {
  it('leaves the group and deletes the chat from the bot client', async () => {
    const transport = new MockTransportAdapter('bot@mock', [
      { chatId: 'group@g.us', displayName: 'Managed Group' }
    ]);

    await expect(decommissionManagedGroup({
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

    await expect(decommissionManagedGroup({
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

    await expect(decommissionManagedGroup({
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

  it('continues with leave and chat deletion when community unlink verification fails', async () => {
    class UnlinkFailsTransport extends MockTransportAdapter {
      override async unlinkCommunityGroup(childGroupJid: string, parentCommunityJid: string): Promise<void> {
        await super.unlinkCommunityGroup(childGroupJid, parentCommunityJid);
        throw new Error('unlink verification failed');
      }
    }
    const transport = new UnlinkFailsTransport(
      'bot@mock',
      [{ chatId: 'child@g.us', displayName: 'Community Child' }],
      [],
      {},
      {},
      {
        'child@g.us': {
          chatId: 'child@g.us',
          linkedParent: 'community@g.us',
          metadataKeys: ['linkedParent'],
          source: 'chat.groupMetadata'
        }
      }
    );

    await expect(decommissionManagedGroup({
      transport,
      chatId: 'child@g.us'
    })).resolves.toMatchObject({
      linkedParentChatId: 'community@g.us',
      communityUnlinked: false,
      communityUnlinkFailed: 'unlink verification failed',
      left: true,
      chatDeleted: true,
      steps: expect.arrayContaining([
        expect.objectContaining({ name: 'unlinkCommunity', status: 'failed', message: 'unlink verification failed' }),
        expect.objectContaining({ name: 'leaveGroup', status: 'succeeded' }),
        expect.objectContaining({ name: 'deleteChat', status: 'succeeded' })
      ])
    });

    expect(transport.sentMessages.map((entry) => entry.kind)).toEqual([
      'unlinkCommunityGroup',
      'leaveGroup',
      'deleteChat'
    ]);
  });

  it('continues with unlink, leave, and chat deletion when participant removal partially fails', async () => {
    class RemovalFailsTransport extends MockTransportAdapter {
      override async getGroupParticipants() {
        return [
          { wid: 'bot@mock', isAdmin: true, isSuperAdmin: false },
          { wid: 'alice@c.us', isAdmin: false, isSuperAdmin: false },
          { wid: 'bob@c.us', isAdmin: false, isSuperAdmin: false }
        ];
      }

      override async removeParticipant(chatId: string, participantWid: string): Promise<void> {
        if (participantWid === 'bob@c.us') {
          throw new Error('cannot remove bob');
        }
        await super.removeParticipant(chatId, participantWid);
      }
    }
    const transport = new RemovalFailsTransport('bot@mock', [
      { chatId: 'group@g.us', displayName: 'Managed Group' }
    ]);

    await expect(decommissionManagedGroup({
      transport,
      chatId: 'group@g.us'
    })).resolves.toMatchObject({
      removedParticipantWids: ['alice@c.us'],
      failedParticipantRemovals: [{ wid: 'bob@c.us', message: 'cannot remove bob' }],
      left: true,
      chatDeleted: true,
      steps: expect.arrayContaining([
        expect.objectContaining({ name: 'removeParticipants', status: 'partial' }),
        expect.objectContaining({ name: 'leaveGroup', status: 'succeeded' }),
        expect.objectContaining({ name: 'deleteChat', status: 'succeeded' })
      ])
    });

    expect(transport.sentMessages.map((entry) => entry.kind)).toEqual([
      'removeParticipant',
      'leaveGroup',
      'deleteChat'
    ]);
  });

  it('marks deleted community children left while retaining pre-unlink archive lineage', async () => {
    const markedLeftChatIds: string[] = [];
    const transport = new MockTransportAdapter(
      'bot@mock',
      [{ chatId: 'child@g.us', displayName: 'Community Child' }],
      [],
      {},
      {},
      {
        'child@g.us': {
          chatId: 'child@g.us',
          linkedParent: 'community@g.us',
          metadataKeys: ['linkedParent'],
          source: 'chat.groupMetadata'
        }
      }
    );

    const result = await decommissionManagedGroup({
      transport,
      chatId: 'child@g.us'
    });
    await markDecommissionedGroupsLeftForArchiveLineage({
      groups: {
        markLeft: async (chatId) => {
          markedLeftChatIds.push(chatId);
          return 1;
        }
      },
      transport,
      result
    });

    expect(result).toMatchObject({
      linkedParentChatId: 'community@g.us',
      communityUnlinked: true,
      left: true,
      chatDeleted: true,
      managementMarkedLeft: true,
      steps: expect.arrayContaining([
        expect.objectContaining({
          name: 'unlinkCommunity',
          status: 'succeeded',
          details: { parentCommunityChatId: 'community@g.us' }
        }),
        expect.objectContaining({
          name: 'managementCleanup',
          status: 'succeeded',
          message: 'Group marked left; retained management metadata for archive lineage.',
          details: expect.objectContaining({
            reason: 'WhatsApp chat absent from live discovery after decommission',
            absentFromLiveGroups: true,
            retainedForArchiveLineage: true,
            markedRows: 1
          })
        })
      ])
    });
    expect(markedLeftChatIds).toEqual(['child@g.us']);
  });

  it('skips management cleanup when the group is still live and the bot did not leave', async () => {
    const markedLeftChatIds: string[] = [];
    const transport = new MockTransportAdapter('bot@mock', [
      { chatId: 'group@g.us', displayName: 'Managed Group' }
    ]);
    const result = {
      chatId: 'group@g.us',
      steps: [],
      removedParticipantWids: [],
      failedParticipantRemovals: [],
      communityUnlinked: false,
      left: false,
      chatDeleted: false
    };

    await markDecommissionedGroupsLeftForArchiveLineage({
      groups: {
        markLeft: async (chatId) => {
          markedLeftChatIds.push(chatId);
          return 1;
        }
      },
      transport,
      result
    });

    expect(markedLeftChatIds).toEqual([]);
    expect(result).toMatchObject({
      managementMarkedLeft: false,
      steps: [
        expect.objectContaining({
          name: 'managementCleanup',
          status: 'skipped',
          message: 'Group still appears live and the bot did not leave.'
        })
      ]
    });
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
