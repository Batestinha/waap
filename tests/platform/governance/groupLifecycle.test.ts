import { describe, expect, it, vi } from 'vitest';
import {
  CommunityDismantlePreflightError,
  GroupDismantlePreflightError,
  dismantleCommunity as dismantleCommunityWithIdentity,
  dismantleManagedGroup as dismantleManagedGroupWithIdentity,
  markDismantledGroupsLeftForArchiveLineage
} from '../../../src/platform/governance/groups/groupLifecycle';
import { dismantleJoinRefusalActive } from '../../../src/platform/governance/groups/dismantleJoinRefusal';
import { TransportCapabilityError } from '../../../src/platform/transport/router';
import { TransportGroupNotFoundError } from '../../../src/platform/transport/transportErrors';
import { MockTransportAdapter, type GroupCapabilities } from '../../support/transportTypes';
import { IdentityAddressTestDouble } from '../../identityAddressTestDouble';

type ManagedDismantleInput = Parameters<typeof dismantleManagedGroupWithIdentity>[0];
type CommunityDismantleInput = Parameters<typeof dismantleCommunityWithIdentity>[0];

function dismantleManagedGroup(
  input: Omit<ManagedDismantleInput, 'identityAddresses'> & Partial<Pick<ManagedDismantleInput, 'identityAddresses'>>
) {
  return dismantleManagedGroupWithIdentity({
    identityAddresses: new IdentityAddressTestDouble(),
    ...input
  });
}

function dismantleCommunity(
  input: Omit<CommunityDismantleInput, 'identityAddresses'> & Partial<Pick<CommunityDismantleInput, 'identityAddresses'>>
) {
  return dismantleCommunityWithIdentity({
    identityAddresses: new IdentityAddressTestDouble(),
    ...input
  });
}

function installSoleBotRoster(transport: MockTransportAdapter, botWid = 'bot@mock'): void {
  const rosters = new Map<string, Array<{ wid: string; isAdmin: boolean; isSuperAdmin: boolean }>>();
  vi.spyOn(transport, 'getGroupParticipants').mockImplementation(async (chatId: string) => {
    let roster = rosters.get(chatId);
    if (!roster) {
      roster = [{ wid: botWid, isAdmin: true, isSuperAdmin: false }];
      rosters.set(chatId, roster);
    }
    return roster.map((participant) => ({ ...participant }));
  });
  const removeParticipant = transport.removeParticipant.bind(transport);
  vi.spyOn(transport, 'removeParticipant').mockImplementation(async (chatId: string, participantWid: string) => {
    const roster = rosters.get(chatId);
    if (roster) {
      rosters.set(chatId, roster.filter((participant) => participant.wid !== participantWid));
    }
    await removeParticipant(chatId, participantWid);
  });
}

describe('dismantle records (12-10)', () => {
  it('records a dismantle the bot verified, with its children, but not a group that was already gone', async () => {
    const transport = new MockTransportAdapter('bot@mock');
    vi.spyOn(transport, 'getKnownGroups').mockResolvedValue([]);
    const recordDismantled = vi.fn(async () => undefined);
    const child = { chatId: 'child@g.us', alreadyAbsent: false, left: true, chatDeleted: false, steps: [] };
    const gone = { chatId: 'gone@g.us', alreadyAbsent: true, left: false, chatDeleted: false, steps: [] };
    const result = { chatId: 'root@g.us', alreadyAbsent: false, left: true, chatDeleted: true, steps: [], childResults: [child, gone] };
    await markDismantledGroupsLeftForArchiveLineage({ groups: { markLeft: vi.fn(async () => 1), recordDismantled }, transport, result: result as never });
    expect(recordDismantled.mock.calls).toEqual([['child@g.us', { chatDeleted: false, parentChatId: 'root@g.us' }], ['root@g.us', { chatDeleted: true }]]);
  });

  it('never fails the dismantle when the record cannot be written', async () => {
    const transport = new MockTransportAdapter('bot@mock');
    vi.spyOn(transport, 'getKnownGroups').mockResolvedValue([]);
    const result = { chatId: 'root@g.us', alreadyAbsent: false, left: true, chatDeleted: true, steps: [] as Array<{ name: string; status: string }> };
    await markDismantledGroupsLeftForArchiveLineage({ groups: { markLeft: vi.fn(async () => 1),
      recordDismantled: vi.fn(async () => { throw new Error('database down'); }) }, transport, result: result as never });
    expect(result).toMatchObject({ managementMarkedLeft: true });
    expect(result.steps).toContainEqual(expect.objectContaining({ name: 'managementCleanup', status: 'succeeded' }));
  });
});

describe('dismantleManagedGroup', () => {
  it('returns an explicit already-absent outcome without attempting mutations', async () => {
    const transport = new MockTransportAdapter('bot@mock');
    const beforeGroupDismantle = vi.fn();
    const getKnownGroups = vi.spyOn(transport, 'getKnownGroups');
    const getGroupCapabilities = vi.spyOn(transport, 'getGroupCapabilities');
    const getGroupParticipants = vi.spyOn(transport, 'getGroupParticipants');
    const removeParticipant = vi.spyOn(transport, 'removeParticipant');
    const unlinkCommunityGroup = vi.spyOn(transport, 'unlinkCommunityGroup');
    const leaveGroup = vi.spyOn(transport, 'leaveGroup');
    const deleteChat = vi.spyOn(transport, 'deleteChat');
    vi.spyOn(transport, 'getGroupMetadataSnapshot').mockRejectedValue(
      new TransportGroupNotFoundError('opaque lookup failure')
    );

    const result = await dismantleManagedGroup({
      transport,
      chatId: 'missing@g.us',
      beforeGroupDismantle
    });
    await markDismantledGroupsLeftForArchiveLineage({
      groups: {
        markLeft: vi.fn(async () => 1)
      },
      transport,
      result
    });

    expect(result).toMatchObject({
      chatId: 'missing@g.us',
      alreadyAbsent: true,
      left: false,
      chatDeleted: false,
      managementMarkedLeft: true,
      steps: expect.arrayContaining([
        expect.objectContaining({
          name: 'readMetadata',
          status: 'skipped',
          details: { code: 'group_not_found' }
        }),
        expect.objectContaining({
          name: 'managementCleanup',
          status: 'succeeded'
        })
      ])
    });
    expect(beforeGroupDismantle).not.toHaveBeenCalled();
    expect(getKnownGroups).not.toHaveBeenCalled();
    expect(getGroupCapabilities).not.toHaveBeenCalled();
    expect(getGroupParticipants).not.toHaveBeenCalled();
    expect(removeParticipant).not.toHaveBeenCalled();
    expect(unlinkCommunityGroup).not.toHaveBeenCalled();
    expect(leaveGroup).not.toHaveBeenCalled();
    expect(deleteChat).not.toHaveBeenCalled();
  });

  it('leaves the group and deletes the chat from the bot client', async () => {
    const transport = new MockTransportAdapter('bot@mock', [
      { chatId: 'group@g.us', displayName: 'Managed Group' }
    ]);
    installSoleBotRoster(transport);

    await expect(dismantleManagedGroup({
      transport,
      chatId: 'group@g.us'
    })).resolves.toMatchObject({
      chatId: 'group@g.us',
      left: true,
      chatDeleted: true
    });

    expect(transport.sentMessages.map((entry) => entry.kind)).toEqual([
      'setGroupMembershipApprovalMode',
      'leaveGroup',
      'deleteChat'
    ]);
    await expect(transport.getKnownGroups()).resolves.toEqual([]);
  });

  it('fails explicitly before mutations when the bot is not a group admin', async () => {
    const transport = new MockTransportAdapter(
      'bot@mock',
      [{ chatId: 'group@g.us', displayName: 'Managed Group' }],
      [],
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

    let error: unknown;
    try {
      await dismantleManagedGroup({
        transport,
        chatId: 'group@g.us'
      });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(GroupDismantlePreflightError);
    expect(error).toMatchObject({
      message: 'Bot is not a group admin for group@g.us.',
      steps: expect.arrayContaining([
        expect.objectContaining({
          name: 'preflightGroupDismantle',
          status: 'failed',
          message: 'Bot is not a group admin for group@g.us.'
        })
      ])
    });
    expect(transport.sentMessages).toEqual([]);
  });

  it('does not unlink or delete the chat when leaving fails', async () => {
    class LeaveFailsTransport extends MockTransportAdapter {
      override async leaveGroup(chatId: string): Promise<void> {
        await super.leaveGroup(chatId);
        throw new Error('already left');
      }
    }
    const transport = new LeaveFailsTransport('bot@mock', [
      { chatId: 'stale-left-group@g.us', displayName: 'Stale Left Group' }
    ]);
    installSoleBotRoster(transport);

    await expect(dismantleManagedGroup({
      transport,
      chatId: 'stale-left-group@g.us'
    })).resolves.toMatchObject({
      chatId: 'stale-left-group@g.us',
      leaveFailed: 'already left',
      left: true,
      whatsAppAbsenceVerified: true,
      chatDeleted: false,
      chatDeleteSkippedReason: 'Bot did not leave, so local chat deletion was not attempted.',
      steps: expect.arrayContaining([
        expect.objectContaining({ name: 'leaveGroup', status: 'failed', message: 'already left' }),
        expect.objectContaining({ name: 'unlinkCommunity', status: 'skipped' }),
        expect.objectContaining({ name: 'deleteChat', status: 'skipped' })
      ])
    });

    expect(transport.sentMessages.map((entry) => entry.kind)).toEqual([
      'setGroupMembershipApprovalMode',
      'leaveGroup'
    ]);
    await expect(transport.getKnownGroups()).resolves.toEqual([]);
  });

  it('does not trust a successful leave acknowledgement while WhatsApp still lists the group', async () => {
    const transport = new MockTransportAdapter('bot@mock', [
      { chatId: 'still-live@g.us', displayName: 'Still Live' }
    ]);
    installSoleBotRoster(transport);
    vi.spyOn(transport, 'leaveGroup').mockResolvedValue(undefined);
    vi.spyOn(transport, 'deleteChat').mockRejectedValue(new Error('local chat delete failed'));

    await expect(dismantleManagedGroup({
      transport,
      chatId: 'still-live@g.us'
    })).resolves.toMatchObject({
      chatId: 'still-live@g.us',
      left: false,
      whatsAppAbsenceVerified: false,
      whatsAppAbsenceVerificationFailed: expect.stringContaining('remains in the authoritative joined-group listing'),
      steps: expect.arrayContaining([
        expect.objectContaining({ name: 'leaveGroup', status: 'succeeded' }),
        expect.objectContaining({ name: 'verifyWhatsAppAbsence', status: 'failed' })
      ])
    });
  });

  it('skips chat deletion when no configured transport provider supports it', async () => {
    class DeleteUnsupportedTransport extends MockTransportAdapter {
      override async deleteChat(): Promise<boolean> {
        throw new TransportCapabilityError('deleteChat', ['whatsmeow']);
      }
    }
    const transport = new DeleteUnsupportedTransport('bot@mock', [
      { chatId: 'group@g.us', displayName: 'Managed Group' }
    ]);
    installSoleBotRoster(transport);

    await expect(dismantleManagedGroup({
      transport,
      chatId: 'group@g.us'
    })).resolves.toMatchObject({
      chatId: 'group@g.us',
      left: true,
      chatDeleted: false,
      chatDeleteSkippedReason: 'No configured WhatsApp transport provider supports deleteChat.',
      steps: expect.arrayContaining([
        expect.objectContaining({ name: 'deleteChat', status: 'skipped' })
      ])
    });
  });

  it('does not delete the local chat when community unlink fails and the subgroup stays linked', async () => {
    class UnlinkFailsTransport extends MockTransportAdapter {
      override async unlinkCommunityGroup(): Promise<void> {
        throw new Error('unlink verification failed');
      }
    }
    const transport = new UnlinkFailsTransport(
      'bot@mock',
      [{ chatId: 'child@g.us', displayName: 'Community Child' }],
      [],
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
    installSoleBotRoster(transport);

    await expect(dismantleManagedGroup({
      transport,
      chatId: 'child@g.us'
    })).resolves.toMatchObject({
      linkedParentChatId: 'community@g.us',
      communityUnlinked: false,
      communityUnlinkFailed: 'unlink verification failed',
      left: true,
      chatDeleted: false,
      chatDeleteSkippedReason: 'Community unlink did not succeed, so local chat deletion was not attempted.',
      steps: expect.arrayContaining([
        expect.objectContaining({ name: 'leaveGroup', status: 'succeeded' }),
        expect.objectContaining({ name: 'unlinkCommunity', status: 'failed', message: 'unlink verification failed' }),
        expect.objectContaining({ name: 'deleteChat', status: 'skipped' })
      ])
    });

    expect(transport.sentMessages.map((entry) => entry.kind)).toEqual([
      'setGroupMembershipApprovalMode',
      'leaveGroup'
    ]);
  });

  it('deletes the local chat when the subgroup is already gone after the bot leaves', async () => {
    class GroupGoneAfterLeaveTransport extends MockTransportAdapter {
      private metadataReads = 0;

      override async getGroupMetadataSnapshot(chatId: string) {
        this.metadataReads += 1;
        if (this.metadataReads > 1) {
          throw new TransportGroupNotFoundError('gone after leave');
        }
        return super.getGroupMetadataSnapshot(chatId);
      }

      override async unlinkCommunityGroup(): Promise<void> {
        throw new Error('unlink cannot verify a departed subgroup');
      }
    }
    const transport = new GroupGoneAfterLeaveTransport(
      'bot@mock',
      [{ chatId: 'child@g.us', displayName: 'Community Child' }],
      [],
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
    installSoleBotRoster(transport);

    await expect(dismantleManagedGroup({
      transport,
      chatId: 'child@g.us'
    })).resolves.toMatchObject({
      linkedParentChatId: 'community@g.us',
      communityUnlinked: true,
      chatDeleted: true,
      steps: expect.arrayContaining([
        expect.objectContaining({
          name: 'unlinkCommunity',
          status: 'succeeded',
          message: 'Subgroup was already absent from the community after the bot left.'
        }),
        expect.objectContaining({ name: 'deleteChat', status: 'succeeded' })
      ])
    });

    expect(transport.sentMessages.map((entry) => entry.kind)).toEqual([
      'setGroupMembershipApprovalMode',
      'leaveGroup',
      'deleteChat'
    ]);
    expect(transport.sentMessages.map((entry) => entry.kind)).not.toContain('unlinkCommunityGroup');
  });

  it('stops before leave, unlink, and local deletion when participant removal fails', async () => {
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

    await expect(dismantleManagedGroup({
      transport,
      chatId: 'group@g.us'
    })).resolves.toMatchObject({
      removedParticipantWids: ['alice@c.us'],
      failedParticipantRemovals: [{ wid: 'bob@c.us', message: 'cannot remove bob' }],
      left: false,
      chatDeleted: false,
      communityUnlinked: false,
      steps: expect.arrayContaining([
        expect.objectContaining({ name: 'removeParticipants', status: 'partial' }),
        expect.objectContaining({
          name: 'leaveGroup',
          status: 'skipped',
          message: 'Participant removal did not finish, so the bot was not left alone on the group.'
        }),
        expect.objectContaining({ name: 'unlinkCommunity', status: 'skipped' }),
        expect.objectContaining({ name: 'deleteChat', status: 'skipped' })
      ])
    });

    expect(transport.sentMessages.map((entry) => entry.kind)).toEqual([
      'setGroupMembershipApprovalMode',
      'removeParticipant'
    ]);
  });

  it('never removes the bot when group participants expose a LID alias for its PN identity', async () => {
    class AliasedBotParticipantTransport extends MockTransportAdapter {
      private roster = [
        { wid: '100000000000001@lid', isAdmin: true, isSuperAdmin: false },
        { wid: '351911111111@c.us', isAdmin: false, isSuperAdmin: false }
      ];

      override async getGroupParticipants() {
        return this.roster.map((participant) => ({ ...participant }));
      }

      override async removeParticipant(chatId: string, participantWid: string): Promise<void> {
        this.roster = this.roster.filter((participant) => participant.wid !== participantWid);
        await super.removeParticipant(chatId, participantWid);
      }
    }
    const transport = new AliasedBotParticipantTransport(
      '351999000101@c.us',
      [{ chatId: 'group@g.us', displayName: 'Managed Group' }]
    );
    const identityAddresses = new IdentityAddressTestDouble([
      {
        wid: '351999000101@c.us',
        aliases: ['351999000101@c.us', '100000000000001@lid'],
        identityId: 'identity-bot'
      },
      { wid: '351911111111@c.us', identityId: 'identity-member' }
    ]);

    await expect(dismantleManagedGroup({
      transport,
      identityAddresses,
      chatId: 'group@g.us'
    })).resolves.toMatchObject({
      removedParticipantWids: ['351911111111@c.us'],
      failedParticipantRemovals: []
    });

    expect(transport.sentMessages.filter((entry) => entry.kind === 'removeParticipant'))
      .toEqual([expect.objectContaining({
        chatId: 'group@g.us',
        payload: { participantWid: '351911111111@c.us' }
      })]);
    expect(transport.sentMessages.map((entry) => entry.kind)).toEqual([
      'setGroupMembershipApprovalMode',
      'removeParticipant',
      'leaveGroup',
      'deleteChat'
    ]);
  });

  it('kicks every other member, leaves only once the bot is last, then unlinks, then deletes locally', async () => {
    class ClearingRosterTransport extends MockTransportAdapter {
      private roster = [
        { wid: 'bot@mock', isAdmin: true, isSuperAdmin: false },
        { wid: 'alice@c.us', isAdmin: false, isSuperAdmin: false }
      ];

      override async getGroupParticipants() {
        return this.roster.map((participant) => ({ ...participant }));
      }

      override async removeParticipant(chatId: string, participantWid: string): Promise<void> {
        this.roster = this.roster.filter((participant) => participant.wid !== participantWid);
        await super.removeParticipant(chatId, participantWid);
      }
    }
    const transport = new ClearingRosterTransport(
      'bot@mock',
      [{ chatId: 'child@g.us', displayName: 'Community Child' }],
      [],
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

    await expect(dismantleManagedGroup({
      transport,
      chatId: 'child@g.us'
    })).resolves.toMatchObject({
      removedParticipantWids: ['alice@c.us'],
      failedParticipantRemovals: [],
      communityUnlinked: true,
      left: true,
      chatDeleted: true,
      steps: expect.arrayContaining([
        expect.objectContaining({
          name: 'fetchParticipants',
          status: 'succeeded',
          details: expect.objectContaining({ purpose: 'confirmBotIsLastMember' })
        })
      ])
    });

    expect(transport.sentMessages.map((entry) => entry.kind)).toEqual([
      'setGroupMembershipApprovalMode',
      'removeParticipant',
      'leaveGroup',
      'unlinkCommunityGroup',
      'deleteChat'
    ]);
  });

  it('turns on join approval and refuses pending requests before removing members', async () => {
    class ClearingRosterTransport extends MockTransportAdapter {
      private roster = [
        { wid: 'bot@mock', isAdmin: true, isSuperAdmin: false },
        { wid: 'alice@c.us', isAdmin: false, isSuperAdmin: false }
      ];

      override async getGroupParticipants() {
        return this.roster.map((participant) => ({ ...participant }));
      }

      override async removeParticipant(chatId: string, participantWid: string): Promise<void> {
        expect(dismantleJoinRefusalActive(chatId)).toBe(true);
        this.roster = this.roster.filter((participant) => participant.wid !== participantWid);
        await super.removeParticipant(chatId, participantWid);
      }
    }
    const transport = new ClearingRosterTransport('bot@mock', [
      { chatId: 'group@g.us', displayName: 'Managed Group' }
    ]);
    transport.membershipRequests = [{ wid: 'pending@c.us', requestedAt: '2026-11-23T00:00:00.000Z' }];

    await expect(dismantleManagedGroup({
      transport,
      chatId: 'group@g.us'
    })).resolves.toMatchObject({
      removedParticipantWids: ['alice@c.us'],
      steps: expect.arrayContaining([
        expect.objectContaining({
          name: 'lockJoins',
          status: 'succeeded',
          details: { membershipApprovalMode: true, refusedRequestCount: 1 }
        })
      ])
    });

    expect(transport.sentMessages.map((entry) => entry.kind)).toEqual([
      'setGroupMembershipApprovalMode',
      'rejectMembershipRequest',
      'removeParticipant',
      'leaveGroup',
      'deleteChat'
    ]);
    expect(transport.sentMessages[0]).toMatchObject({ payload: { enabled: true } });
    expect(transport.sentMessages[1]).toMatchObject({ payload: { participantWid: 'pending@c.us' } });
    expect(dismantleJoinRefusalActive('group@g.us')).toBe(false);
  });

  it('does not remove members when join approval cannot be turned on', async () => {
    class ApprovalFailsTransport extends MockTransportAdapter {
      override async getGroupParticipants() {
        return [
          { wid: 'bot@mock', isAdmin: true, isSuperAdmin: false },
          { wid: 'alice@c.us', isAdmin: false, isSuperAdmin: false }
        ];
      }

      override async setGroupMembershipApprovalMode(): Promise<void> {
        throw new Error('approval rejected');
      }
    }
    const transport = new ApprovalFailsTransport('bot@mock', [
      { chatId: 'group@g.us', displayName: 'Managed Group' }
    ]);

    await expect(dismantleManagedGroup({
      transport,
      chatId: 'group@g.us'
    })).resolves.toMatchObject({
      removedParticipantWids: [],
      left: false,
      chatDeleted: false,
      participantRemovalSkippedReason: 'Join approval could not be turned on, so members were not removed.',
      steps: expect.arrayContaining([
        expect.objectContaining({ name: 'lockJoins', status: 'failed', message: 'approval rejected' }),
        expect.objectContaining({
          name: 'removeParticipants',
          status: 'skipped',
          message: 'Join approval could not be turned on, so members were not removed.'
        }),
        expect.objectContaining({ name: 'leaveGroup', status: 'skipped' }),
        expect.objectContaining({ name: 'deleteChat', status: 'skipped' })
      ])
    });
    expect(transport.sentMessages.map((entry) => entry.kind)).not.toContain('removeParticipant');
    expect(dismantleJoinRefusalActive('group@g.us')).toBe(false);
  });

  it('does not leave when a member is still present after removal', async () => {
    class StickyMemberTransport extends MockTransportAdapter {
      override async getGroupParticipants() {
        return [
          { wid: 'bot@mock', isAdmin: true, isSuperAdmin: false },
          { wid: 'alice@c.us', isAdmin: false, isSuperAdmin: false }
        ];
      }
    }
    const transport = new StickyMemberTransport('bot@mock', [
      { chatId: 'group@g.us', displayName: 'Managed Group' }
    ]);

    await expect(dismantleManagedGroup({
      transport,
      chatId: 'group@g.us'
    })).resolves.toMatchObject({
      removedParticipantWids: ['alice@c.us'],
      failedParticipantRemovals: [{ wid: 'alice@c.us', message: 'Participant remained after removal.' }],
      left: false,
      chatDeleted: false,
      steps: expect.arrayContaining([
        expect.objectContaining({ name: 'leaveGroup', status: 'skipped' }),
        expect.objectContaining({ name: 'deleteChat', status: 'skipped' })
      ])
    });

    expect(transport.sentMessages.map((entry) => entry.kind)).toEqual([
      'setGroupMembershipApprovalMode',
      'removeParticipant'
    ]);
  });

  it('runs the pre-dismantle hook before mutating each child and the community root group', async () => {
    const calls: string[] = [];
    class RecordingTransport extends MockTransportAdapter {
      override async getCommunityLinkedGroups(parentCommunityJid: string) {
        calls.push(`list:${parentCommunityJid}`);
        return super.getCommunityLinkedGroups(parentCommunityJid);
      }

      override async getGroupMetadataSnapshot(chatId: string) {
        calls.push(`metadata:${chatId}`);
        return super.getGroupMetadataSnapshot(chatId);
      }

      override async leaveGroup(chatId: string): Promise<void> {
        calls.push(`leave:${chatId}`);
        return super.leaveGroup(chatId);
      }

      override async deactivateCommunity(chatId: string): Promise<void> {
        calls.push(`deactivate:${chatId}`);
        return super.deactivateCommunity(chatId);
      }
    }
    const transport = new RecordingTransport(
      'bot@mock',
      [
        { chatId: 'community@g.us', displayName: 'Community' },
        { chatId: 'child@g.us', displayName: 'Child' }
      ],
      [],
      {},
      {
        'community@g.us': { chatId: 'community@g.us', isCommunity: true, metadataKeys: [], source: 'chat.groupMetadata' },
        'child@g.us': { chatId: 'child@g.us', linkedParent: 'community@g.us', metadataKeys: [], source: 'chat.groupMetadata' }
      },
      capabilities({ botIsSuperAdmin: true })
    );
    installSoleBotRoster(transport);

    await dismantleCommunity({
      transport,
      chatId: 'community@g.us',
      beforeGroupDismantle: async (chatId) => {
        calls.push(`archive:${chatId}`);
      }
    });

    expect(calls.indexOf('archive:child@g.us')).toBeLessThan(calls.indexOf('leave:child@g.us'));
    expect(calls.indexOf('archive:community@g.us')).toBeLessThan(calls.indexOf('leave:child@g.us'));
    expect(calls.indexOf('archive:community@g.us')).toBeLessThan(calls.indexOf('deactivate:community@g.us'));
    expect(calls.indexOf('archive:community@g.us')).toBeLessThan(calls.indexOf('leave:community@g.us'));
    expect(calls).toEqual(expect.arrayContaining([
      'list:community@g.us',
      'archive:community@g.us',
      'archive:child@g.us',
      'leave:child@g.us',
      'deactivate:community@g.us',
      'leave:community@g.us'
    ]));
  });

  it('fails community dismantle before mutations when the bot lacks community owner or child admin authority', async () => {
    class PerChatCapabilitiesTransport extends MockTransportAdapter {
      constructor(private readonly byChatId: Record<string, GroupCapabilities>) {
        super(
          'bot@mock',
          [
            { chatId: 'community@g.us', displayName: 'Community' },
            { chatId: 'child-a@g.us', displayName: 'Child A' },
            { chatId: 'child-b@g.us', displayName: 'Child B' }
          ],
          [],
          {},
          {
            'community@g.us': { chatId: 'community@g.us', isCommunity: true, metadataKeys: [], source: 'chat.groupMetadata' },
            'child-a@g.us': { chatId: 'child-a@g.us', linkedParent: 'community@g.us', metadataKeys: [], source: 'chat.groupMetadata' },
            'child-b@g.us': { chatId: 'child-b@g.us', linkedParent: 'community@g.us', metadataKeys: [], source: 'chat.groupMetadata' }
          }
        );
      }

      override async getGroupCapabilities(chatId?: string): Promise<GroupCapabilities> {
        return chatId ? this.byChatId[chatId] ?? super.getGroupCapabilities() : super.getGroupCapabilities();
      }
    }
    const transport = new PerChatCapabilitiesTransport({
      'community@g.us': capabilities({ botIsSuperAdmin: false }),
      'child-a@g.us': capabilities(),
      'child-b@g.us': capabilities({ botIsAdmin: false })
    });

    let error: unknown;
    try {
      await dismantleCommunity({
        transport,
        chatId: 'community@g.us'
      });
    } catch (caught) {
      error = caught;
    }

    expect(error).toBeInstanceOf(CommunityDismantlePreflightError);
    expect(error).toMatchObject({
      message: expect.stringContaining('Bot is not the community owner for community@g.us.')
    });
    expect(error).toMatchObject({
      message: expect.stringContaining('Bot is not an admin of child group(s): child-b@g.us.')
    });
    expect(error).toMatchObject({
      steps: expect.arrayContaining([
        expect.objectContaining({
          name: 'preflightCommunityDismantle',
          status: 'failed',
          message: expect.stringContaining('child-b@g.us')
        })
      ])
    });
    expect(transport.sentMessages).toEqual([]);
  });

  it('dismantles every child, deactivates the community, then dismantles the leftover root group', async () => {
    const transport = new MockTransportAdapter(
      'bot@mock',
      [
        { chatId: 'community@g.us', displayName: 'Community' },
        { chatId: 'child@g.us', displayName: 'Child' }
      ],
      [],
      {},
      {
        'community@g.us': { chatId: 'community@g.us', isCommunity: true, metadataKeys: [], source: 'chat.groupMetadata' },
        'child@g.us': { chatId: 'child@g.us', linkedParent: 'community@g.us', metadataKeys: [], source: 'chat.groupMetadata' }
      },
      capabilities({ botIsSuperAdmin: true })
    );
    installSoleBotRoster(transport);

    await expect(dismantleCommunity({
      transport,
      chatId: 'community@g.us'
    })).resolves.toMatchObject({
      chatId: 'community@g.us',
      communityDeactivated: true,
      left: true,
      chatDeleted: true,
      childResults: [expect.objectContaining({
        chatId: 'child@g.us',
        left: true,
        chatDeleted: true
      })],
      steps: expect.arrayContaining([
        expect.objectContaining({ name: 'preflightCommunityDismantle', status: 'succeeded' }),
        expect.objectContaining({ name: 'dismantleCommunityChild', status: 'succeeded', details: { chatId: 'child@g.us' } }),
        expect.objectContaining({ name: 'deactivateCommunity', status: 'succeeded' }),
        expect.objectContaining({ name: 'dismantleCommunityRootGroup', status: 'succeeded', details: { chatId: 'community@g.us' } })
      ])
    });

    expect(transport.sentMessages.map((entry) => `${entry.kind}:${entry.chatId}`)).toEqual([
      'setGroupMembershipApprovalMode:child@g.us',
      'leaveGroup:child@g.us',
      'unlinkCommunityGroup:community@g.us',
      'deleteChat:child@g.us',
      'deactivateCommunity:community@g.us',
      'setGroupMembershipApprovalMode:community@g.us',
      'leaveGroup:community@g.us',
      'deleteChat:community@g.us'
    ]);
  });

  it('lets community deactivation detach the mandatory announcement group', async () => {
    const transport = new MockTransportAdapter(
      'bot@mock',
      [
        { chatId: 'community@g.us', displayName: 'Community' },
        { chatId: 'announcement@g.us', displayName: 'Announcements' }
      ],
      [],
      {},
      {
        'community@g.us': { chatId: 'community@g.us', isCommunity: true, metadataKeys: [], source: 'chat.groupMetadata' },
        'announcement@g.us': {
          chatId: 'announcement@g.us',
          linkedParent: 'community@g.us',
          isCommunityAnnounce: true,
          metadataKeys: [],
          source: 'chat.groupMetadata'
        }
      },
      capabilities({ botIsSuperAdmin: true })
    );
    installSoleBotRoster(transport);

    const result = await dismantleCommunity({ transport, chatId: 'community@g.us' });

    expect(result.childResults?.[0]?.steps).toEqual(expect.arrayContaining([
      expect.objectContaining({
        name: 'unlinkCommunity',
        status: 'skipped',
        message: 'WhatsApp announcement groups are detached by community deactivation.'
      })
    ]));
    expect(transport.sentMessages.map((entry) => `${entry.kind}:${entry.chatId}`)).not.toContain(
      'unlinkCommunityGroup:community@g.us'
    );
    expect(transport.sentMessages.map((entry) => `${entry.kind}:${entry.chatId}`)).toEqual([
      'deactivateCommunity:community@g.us',
      'setGroupMembershipApprovalMode:announcement@g.us',
      'leaveGroup:announcement@g.us',
      'deleteChat:announcement@g.us',
      'setGroupMembershipApprovalMode:community@g.us',
      'leaveGroup:community@g.us',
      'deleteChat:community@g.us'
    ]);
    expect(result.communityDeactivated).toBe(true);
  });

  it('resumes community dismantle when a previously processed child is already absent', async () => {
    class PartiallyDismantledCommunityTransport extends MockTransportAdapter {
      override async getGroupCapabilities(chatId?: string): Promise<GroupCapabilities> {
        if (chatId === 'missing-child@g.us') {
          throw new TransportGroupNotFoundError('child already absent');
        }
        return super.getGroupCapabilities();
      }

      override async getGroupMetadataSnapshot(chatId: string) {
        if (chatId === 'missing-child@g.us') {
          throw new TransportGroupNotFoundError('child already absent');
        }
        return super.getGroupMetadataSnapshot(chatId);
      }
    }
    const transport = new PartiallyDismantledCommunityTransport(
      'bot@mock',
      [
        { chatId: 'community@g.us', displayName: 'Community' },
        { chatId: 'missing-child@g.us', displayName: 'Missing child' }
      ],
      [],
      {},
      {
        'community@g.us': { chatId: 'community@g.us', isCommunity: true, metadataKeys: [], source: 'chat.groupMetadata' },
        'missing-child@g.us': { chatId: 'missing-child@g.us', linkedParent: 'community@g.us', metadataKeys: [], source: 'chat.groupMetadata' }
      },
      capabilities({ botIsSuperAdmin: true })
    );
    installSoleBotRoster(transport);

    await expect(dismantleCommunity({ transport, chatId: 'community@g.us' })).resolves.toMatchObject({
      communityDeactivated: true,
      childResults: [expect.objectContaining({
        chatId: 'missing-child@g.us',
        alreadyAbsent: true
      })]
    });
  });

  it('recovers a deactivation transport error when authoritative state already changed', async () => {
    class DeactivateFailsTransport extends MockTransportAdapter {
      override async deactivateCommunity(chatId: string): Promise<void> {
        await super.deactivateCommunity(chatId);
        throw new Error('deactivateCommunity unsupported');
      }
    }
    const transport = new DeactivateFailsTransport(
      'bot@mock',
      [
        { chatId: 'community@g.us', displayName: 'Community' },
        { chatId: 'child@g.us', displayName: 'Child' }
      ],
      [],
      {},
      {
        'community@g.us': { chatId: 'community@g.us', isCommunity: true, metadataKeys: [], source: 'chat.groupMetadata' },
        'child@g.us': { chatId: 'child@g.us', linkedParent: 'community@g.us', metadataKeys: [], source: 'chat.groupMetadata' }
      },
      capabilities({ botIsSuperAdmin: true })
    );
    installSoleBotRoster(transport);

    await expect(dismantleCommunity({
      transport,
      chatId: 'community@g.us'
    })).resolves.toMatchObject({
      chatId: 'community@g.us',
      communityDeactivated: true,
      left: true,
      chatDeleted: true,
      childResults: [expect.objectContaining({
        chatId: 'child@g.us',
        left: true,
        chatDeleted: true
      })],
      steps: expect.arrayContaining([
        expect.objectContaining({
          name: 'deactivateCommunity',
          status: 'succeeded',
          details: expect.objectContaining({ recoveredAfterTransportFailure: true })
        })
      ])
    });

    expect(transport.sentMessages.map((entry) => `${entry.kind}:${entry.chatId}`)).toEqual([
      'setGroupMembershipApprovalMode:child@g.us',
      'leaveGroup:child@g.us',
      'unlinkCommunityGroup:community@g.us',
      'deleteChat:child@g.us',
      'deactivateCommunity:community@g.us',
      'setGroupMembershipApprovalMode:community@g.us',
      'leaveGroup:community@g.us',
      'deleteChat:community@g.us'
    ]);
  });

  it('does not dismantle the leftover root when deactivation fails and WhatsApp stays active', async () => {
    class DeactivateUnavailableTransport extends MockTransportAdapter {
      override async deactivateCommunity(): Promise<void> {
        throw new Error('deactivateCommunity unsupported');
      }
    }
    const transport = new DeactivateUnavailableTransport(
      'bot@mock',
      [{ chatId: 'community@g.us', displayName: 'Community' }],
      [],
      {},
      {
        'community@g.us': {
          chatId: 'community@g.us',
          isCommunity: true,
          metadataKeys: [],
          source: 'whatsmeow.GetGroupInfo'
        }
      },
      capabilities({ botIsSuperAdmin: true })
    );
    const leaveGroup = vi.spyOn(transport, 'leaveGroup');

    await expect(dismantleCommunity({
      transport,
      chatId: 'community@g.us'
    })).resolves.toMatchObject({
      chatId: 'community@g.us',
      communityDeactivated: false,
      communityDeactivateFailed: 'deactivateCommunity unsupported',
      left: false,
      steps: expect.arrayContaining([
        expect.objectContaining({
          name: 'deactivateCommunity',
          status: 'failed',
          message: 'deactivateCommunity unsupported'
        })
      ])
    });

    expect(leaveGroup).not.toHaveBeenCalled();
  });

  it('does not trust a community deactivate acknowledgement without stable metadata evidence', async () => {
    const transport = new MockTransportAdapter(
      'bot@mock',
      [{ chatId: 'community@g.us', displayName: 'Community' }],
      [],
      {},
      {
        'community@g.us': {
          chatId: 'community@g.us',
          isCommunity: true,
          metadataKeys: [],
          source: 'whatsmeow.GetGroupInfo'
        }
      },
      capabilities({ botIsSuperAdmin: true })
    );
    const deactivateCommunity = vi.spyOn(transport, 'deactivateCommunity').mockResolvedValue(undefined);
    const leaveGroup = vi.spyOn(transport, 'leaveGroup');

    await expect(dismantleCommunity({
      transport,
      chatId: 'community@g.us'
    })).resolves.toMatchObject({
      chatId: 'community@g.us',
      communityDeactivated: false,
      communityDeactivateFailed: 'Authoritative WhatsApp metadata still identifies community@g.us as an active community.',
      left: false,
      steps: expect.arrayContaining([expect.objectContaining({
        name: 'deactivateCommunity',
        status: 'failed',
        message: 'Authoritative WhatsApp metadata still identifies community@g.us as an active community.'
      })])
    });

    expect(deactivateCommunity).toHaveBeenCalledOnce();
    expect(leaveGroup).not.toHaveBeenCalled();
  });

  it('marks deleted community children left while retaining pre-unlink archive lineage', async () => {
    const markedLeftChatIds: string[] = [];
    const transport = new MockTransportAdapter(
      'bot@mock',
      [{ chatId: 'child@g.us', displayName: 'Community Child' }],
      [],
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
    installSoleBotRoster(transport);

    const result = await dismantleManagedGroup({
      transport,
      chatId: 'child@g.us'
    });
    await markDismantledGroupsLeftForArchiveLineage({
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
            reason: 'WhatsApp chat absent from live discovery after dismantle',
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
      alreadyAbsent: false,
      steps: [],
      removedParticipantWids: [],
      failedParticipantRemovals: [],
      communityUnlinked: false,
      left: false,
      chatDeleted: false
    };

    await markDismantledGroupsLeftForArchiveLineage({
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
      steps: expect.arrayContaining([
        expect.objectContaining({
          name: 'verifyWhatsAppAbsence',
          status: 'failed'
        }),
        expect.objectContaining({
          name: 'managementCleanup',
          status: 'skipped',
          message: 'Group still appears in the authoritative WhatsApp joined-group listing.'
        })
      ])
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
