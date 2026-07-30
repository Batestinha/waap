import { describe, expect, it, vi } from 'vitest';
import { OperatorConsoleProviderMethodService } from '../src/platform/operatorConsole/providerMethodService';

describe('OperatorConsoleProviderMethodService', () => {
  it.each(['linkCommunityGroup', 'unlinkCommunityGroup'])(
    'rejects provider policy overrides for whatsmeow-owned %s',
    async (methodName) => {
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
        message: `${methodName} is owned by whatsmeow and cannot be overridden by provider policy.`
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
      policies: [{
        providerId: 'web',
        methodName: 'pinMessage',
        enabled: true,
        preferenceOrder: 1,
        fallbackOrder: null,
        config: {}
      }],
      ownership: [{
        methodName: 'linkCommunityGroup',
        ownerProviderId: 'whatsmeow'
      }, {
        methodName: 'unlinkCommunityGroup',
        ownerProviderId: 'whatsmeow'
      }]
    });
  });
});
