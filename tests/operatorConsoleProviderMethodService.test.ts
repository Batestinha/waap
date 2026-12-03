import { describe, expect, it, vi } from 'vitest';
import { OperatorConsoleProviderMethodService } from '../src/platform/operatorConsole/providerMethodService';

describe('OperatorConsoleProviderMethodService', () => {
  it.each([
    ['markMessageRead', 'whatsmeow'],
    ['editMessage', 'whatsmeow'],
    ['pinMessage', 'whatsmeow'],
    ['unpinMessage', 'whatsmeow'],
    ['getCommunityLinkedGroups', 'whatsmeow'],
    ['listCommunityGroupSuggestions', 'baileys'],
    ['rejectCommunityGroupSuggestion', 'baileys'],
    ['createCommunitySubgroupCandidate', 'baileys'],
    ['getGroupMetadataSnapshot', 'whatsmeow'],
    ['claimRequiredGroupCreatorAdd', 'whatsmeow'],
    ['addRequiredGroupCreatorOnce', 'whatsmeow'],
    ['clearCommunityPendingInviteV4Participants', 'baileys'],
    ['linkCommunityGroup', 'baileys'],
    ['unlinkCommunityGroup', 'baileys']
  ] as const)(
    'rejects provider policy overrides for fixed-owner %s',
    async (methodName, ownerProviderId) => {
      const upsert = vi.fn();
      const service = new OperatorConsoleProviderMethodService({
        whatsAppAccount: {
          findUnique: vi.fn(async () => ({
            id: 'account-a',
            displayName: 'Account A',
            phoneNumber: '351900000000'
          }))
        },
        whatsAppProviderMethodPolicy: {
          upsert,
          findMany: vi.fn(async () => [])
        }
      } as never);

      await expect(service.savePolicy('account-a', {
        providerId: 'web',
        methodName,
        enabled: true,
        preferenceOrder: 0
      })).rejects.toMatchObject({
        statusCode: 409,
        message: `${methodName} is owned by ${ownerProviderId} and cannot be overridden by provider policy.`
      });
      expect(upsert).not.toHaveBeenCalled();
    }
  );

  it('filters stale owned-method rows and returns fixed ownership metadata', async () => {
    const service = new OperatorConsoleProviderMethodService({
      whatsAppAccount: {
        findUnique: vi.fn(async () => ({
          id: 'account-a',
          displayName: 'Account A',
          phoneNumber: '351900000000'
        }))
      },
      whatsAppProviderMethodPolicy: {
        findMany: vi.fn(async () => [{
          providerId: 'web',
          methodName: 'linkCommunityGroup',
          enabled: true,
          preferenceOrder: 0,
          fallbackOrder: null,
          configJson: {}
        }, {
          providerId: 'web',
          methodName: 'pinMessage',
          enabled: true,
          preferenceOrder: 1,
          fallbackOrder: null,
          configJson: {}
        }])
      }
    } as never);

    await expect(service.policy('account-a')).resolves.toEqual({
      whatsAppAccountId: 'account-a',
      policies: [],
      ownership: [{methodName:'voteInPoll',ownerProviderId:'whatsmeow'},{methodName:'getGroupMembershipRequests',ownerProviderId:'whatsmeow'},{methodName:'joinGroupByInvite',ownerProviderId:'whatsmeow'},{
        methodName: 'markMessageRead',
        ownerProviderId: 'whatsmeow'
      }, {
        methodName: 'editMessage',
        ownerProviderId: 'whatsmeow'
      }, {
        methodName: 'pinMessage',
        ownerProviderId: 'whatsmeow'
      }, {
        methodName: 'unpinMessage',
        ownerProviderId: 'whatsmeow'
      }, {
        methodName: 'getCommunityLinkedGroups',
        ownerProviderId: 'whatsmeow'
      }, {
        methodName: 'listCommunityGroupSuggestions',
        ownerProviderId: 'baileys'
      }, {
        methodName: 'rejectCommunityGroupSuggestion',
        ownerProviderId: 'baileys'
      }, {
        methodName: 'getUserProfileNames',
        ownerProviderId: 'whatsmeow'
      }, {
        methodName: 'createCommunitySubgroupCandidate',
        ownerProviderId: 'baileys'
      }, {
        methodName: 'getGroupMetadataSnapshot',
        ownerProviderId: 'whatsmeow'
      }, {
        methodName: 'claimRequiredGroupCreatorAdd',
        ownerProviderId: 'whatsmeow'
      }, {
        methodName: 'addRequiredGroupCreatorOnce',
        ownerProviderId: 'whatsmeow'
      }, {
        methodName: 'setGroupMessagesAdminsOnly',
        ownerProviderId: 'whatsmeow'
      }, {
        methodName: 'setGroupInfoAdminsOnly',
        ownerProviderId: 'whatsmeow'
      }, {
        methodName: 'setGroupAddMembersAdminsOnly',
        ownerProviderId: 'whatsmeow'
      }, {
        methodName: 'setGroupInviteLinkAdminsOnly',
        ownerProviderId: 'whatsmeow'
      }, {
        methodName: 'setGroupMembershipApprovalMode',
        ownerProviderId: 'whatsmeow'
      }, {
        methodName: 'setGroupDisappearingMessages',
        ownerProviderId: 'whatsmeow'
      }, {
        methodName: 'reconcileGroupSettings',
        ownerProviderId: 'whatsmeow'
      }, {
        methodName: 'setGroupDescription',
        ownerProviderId: 'whatsmeow'
      }, {
        methodName: 'probeCommunitySubgroupLink',
        ownerProviderId: 'baileys'
      }, {
        methodName: 'rearmNeverAttemptedCommunitySubgroupLink',
        ownerProviderId: 'baileys'
      }, {
        methodName: 'clearCommunityPendingInviteV4Participants',
        ownerProviderId: 'baileys'
      }, {
        methodName: 'linkCommunityGroup',
        ownerProviderId: 'baileys'
      }, {
        methodName: 'unlinkCommunityGroup',
        ownerProviderId: 'baileys'
      }, {
        methodName: 'deleteChat',
        ownerProviderId: 'whatsmeow'
      }]
    });
  });
});
