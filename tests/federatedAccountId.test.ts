import { describe, expect, it } from 'vitest';
import { federatedAccountColumns, federatedAccountWhere, federatedLinkAccountId } from '../src/platform/identity/federatedSubjectLink';

const uuid = '2D6F9204-3713-4F98-8B7D-4D94762BDE88';

describe('federated link account ids', () => {
  it('reads the generic column, falling back to the Topomare UUID on older links', () => {
    expect(federatedLinkAccountId({ accountId: 'user-42', topomareUserId: null })).toBe('user-42');
    expect(federatedLinkAccountId({ accountId: null, topomareUserId: uuid.toLowerCase() })).toBe(uuid.toLowerCase());
    expect(() => federatedLinkAccountId({ accountId: null, topomareUserId: null })).toThrow();
  });

  it('fills the deprecated column only for UUID account ids', () => {
    expect(federatedAccountColumns('user-42')).toEqual({ accountId: 'user-42', topomareUserId: null });
    expect(federatedAccountColumns(uuid)).toEqual({ accountId: uuid, topomareUserId: uuid.toLowerCase() });
  });

  it('matches either column for UUIDs and only the generic one otherwise', () => {
    expect(federatedAccountWhere('user-42')).toEqual({ OR: [{ accountId: 'user-42' }] });
    expect(federatedAccountWhere(uuid)).toEqual({ OR: [{ accountId: uuid }, { topomareUserId: uuid.toLowerCase() }] });
  });
});
