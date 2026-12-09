import { describe, expect, it, vi } from 'vitest';
import { OperatorConsoleProviderMethodService } from '../src/platform/operatorConsole/providerMethodService';
import { fixedTransportMethodOwnership } from '../src/platform/transport/capabilities';

describe('OperatorConsoleProviderMethodService', () => {
  it.each([
    ['markMessageRead', 'whatsmeow'],
    ['editMessage', 'whatsmeow'],
    ['pinMessage', 'whatsmeow'],
    ['unpinMessage', 'whatsmeow'],
    ['getCommunityLinkedGroups', 'whatsmeow'],
    ['listCommunityGroupSuggestions', 'whatsmeow'],
    ['rejectCommunityGroupSuggestion', 'whatsmeow'],
    ['createCommunitySubgroupCandidate', 'whatsmeow'],
    ['getGroupMetadataSnapshot', 'whatsmeow'],
    ['claimRequiredGroupCreatorAdd', 'whatsmeow'],
    ['addRequiredGroupCreatorOnce', 'whatsmeow'],
    ['clearCommunityPendingInviteV4Participants', 'whatsmeow'],
    ['linkCommunityGroup', 'whatsmeow'],
    ['unlinkCommunityGroup', 'whatsmeow'],
    ['probeCommunitySubgroupLink', 'whatsmeow'],
    ['rearmNeverAttemptedCommunitySubgroupLink', 'whatsmeow'],
    ['operateCommunitySuggestions', 'whatsmeow'],
    ['getBusinessCatalog', 'whatsmeow']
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

    // The stored rows name the retired bot Web provider and an owned method: both are stale and dropped.
    const result = await service.policy('account-a') as { whatsAppAccountId: string; policies: unknown[]; ownership: unknown[] };
    expect(result).toMatchObject({ whatsAppAccountId: 'account-a', policies: [] });
    expect(result.ownership).toEqual(fixedTransportMethodOwnership());
    expect(result.ownership).toEqual(expect.arrayContaining([
      { methodName: 'pinMessage', ownerProviderId: 'whatsmeow' },
      { methodName: 'operateChat', ownerProviderId: 'whatsmeow' },
      { methodName: 'operateContact', ownerProviderId: 'whatsmeow' },
      { methodName: 'sendNativeWebMessage', ownerProviderId: 'whatsmeow' },
      { methodName: 'listCommunityGroupSuggestions', ownerProviderId: 'whatsmeow' },
      { methodName: 'getBusinessCatalog', ownerProviderId: 'whatsmeow' }
    ]));
    // Nothing is fixed to Baileys any more.
    expect(result.ownership).not.toEqual(expect.arrayContaining([expect.objectContaining({ ownerProviderId: 'baileys' })]));
  });
});
