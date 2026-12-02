import { afterEach, describe, expect, it, vi } from 'vitest';
import { IdentityAddressService } from '../src/platform/identity/identityAddressService';
import { SubownerManager } from '../src/platform/governance/subowners/subownerManager';
import { identityAddressResolution } from './identityAddressTestDouble';

describe('SubownerManager identity projection', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('lists stable identity IDs and service-projected PN/LID addresses', async () => {
    const resolveStableIdentityById = vi.spyOn(
      IdentityAddressService.prototype,
      'resolveStableIdentityById'
    ).mockResolvedValue(identityAddressResolution(
      '351912345678@c.us',
      ['351912345678@c.us', '100000000000001@lid'],
      '351912345678@c.us',
      'Current Name',
      'identity-subowner'
    ));
    const db = {
      subowner: {
        findMany: vi.fn().mockResolvedValue([{
          identityId: 'identity-subowner',
          identity: { wid: '100000000000001@lid', displayName: 'Old Name' },
          createdAt: new Date('2026-08-05T00:00:00.000Z')
        }])
      }
    };
    const manager = new SubownerManager(
      db as never,
      { record: vi.fn().mockResolvedValue(undefined) },
      'account-1',
      'runtime-1'
    );

    await expect(manager.listSubowners()).resolves.toEqual([{
      identityId: 'identity-subowner',
      wid: '351912345678@c.us',
      lid: '100000000000001@lid',
      displayName: 'Current Name',
      createdAt: new Date('2026-08-05T00:00:00.000Z')
    }]);
    expect(resolveStableIdentityById).toHaveBeenCalledWith('identity-subowner', 'web');
  });
});
