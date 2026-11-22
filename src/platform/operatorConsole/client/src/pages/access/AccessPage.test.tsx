import { describe, expect, it } from 'vitest';
import { isAdminRole, roleLabel, roleSelectOptions, scopeAdministratorSummary } from './AccessPage';

describe('Access role presentation', () => {
  const metadata = new Map([
    ['scope_admin', { label: 'Scope Admin', administrator: true }],
    ['official.community-admin:group-admin', { label: 'Group Admin', ownerPluginName: 'Community Administration Assistant', administrator: true }],
    ['vendor.poll:editor', { label: 'Editor', ownerPluginName: 'Polls', administrator: false }]
  ]);

  it('uses API labels and groups plugin roles in the picker', () => {
    expect(roleLabel('official.community-admin:group-admin', metadata)).toBe('Group Admin');
    expect(roleSelectOptions([...metadata.keys()], metadata)).toEqual([
      { label: 'Built-in roles', options: [{ value: 'scope_admin', label: 'Scope Admin' }] },
      { label: 'Community Administration Assistant', options: [{ value: 'official.community-admin:group-admin', label: 'Group Admin' }] },
      { label: 'Polls', options: [{ value: 'vendor.poll:editor', label: 'Editor' }] }
    ]);
  });

  it('shows only backend-classified administrators in their assigned scope', () => {
    expect(isAdminRole('official.community-admin:group-admin', metadata)).toBe(true);
    expect(isAdminRole('vendor.poll:editor', metadata)).toBe(false);
    const assignments = [
      { scopeId: 'group-1', roleName: 'official.community-admin:group-admin', principalDisplayName: 'Ana' },
      { scopeId: 'group-1', roleName: 'vendor.poll:editor', principalDisplayName: 'Ben' },
      { scopeId: 'group-2', roleName: 'scope_admin', principalDisplayName: 'Cleo' }
    ];
    expect(scopeAdministratorSummary('group-1', assignments, metadata)).toBe('Ana · Group Admin');
    expect(scopeAdministratorSummary('group-2', assignments, metadata)).toBe('Cleo · Scope Admin');
  });
});
