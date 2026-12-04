import { describe, expect, it } from 'vitest';
import { permissionAccessRows } from './permissionAccessState';
import type { JsonRecord } from '../components/value';

const member = (id: string, extra: JsonRecord = {}) => ({ identityId: id, wid: `${id}@lid`, currentManagedGroupMember: true, ...extra });
const input = {
  action: 'events.create.topomare', overrides: [], explicitIdentityIds: [],
  allowScopeMembers: true, pluginEnabled: true
};

describe('effective permission member checkboxes', () => {
  it('checks all 51 members when only 40 have explicit grants, without turning inherited access into grants', () => {
    const explicitIdentityIds = Array.from({ length: 40 }, (_, index) => String(index));
    const rows = permissionAccessRows({ ...input, explicitIdentityIds,
      accounts: Array.from({ length: 51 }, (_, index) => member(String(index))) });
    expect(rows.filter(row => row.allowed)).toHaveLength(51);
    expect(rows.filter(row => row.explicit)).toHaveLength(40);
    expect(rows.every(row => row.inherited && !row.editable)).toBe(true);
    expect(explicitIdentityIds).toHaveLength(40);
  });

  it('keeps members without grants visible and unchecked when membership access is off', () => {
    const rows = permissionAccessRows({ ...input, allowScopeMembers: false, explicitIdentityIds: ['a'],
      accounts: [member('a'), member('b')] });
    expect(rows.map(row => [row.identityId, row.allowed, row.editable, row.source])).toEqual([
      ['a', true, true, 'Explicit grant'], ['b', false, true, 'No permission']
    ]);
  });

  it('respects explicit denies, expired denies, and a confirmed allow replacing a deny', () => {
    const base = { ...input, accounts: [member('a')], overrides: [{
      principalIdentityId: 'a', permissionAction: input.action, effect: 'DENY'
    }] };
    expect(permissionAccessRows(base)[0]).toMatchObject({ allowed: false, source: 'Explicitly denied', editable: true });
    expect(permissionAccessRows({ ...base, explicitIdentityIds: ['a'] })[0]?.allowed).toBe(true);
    expect(permissionAccessRows({ ...base, overrides: [{ ...base.overrides[0], expiresAt: '2020-01-01' }] })[0]?.allowed).toBe(true);
  });

  it('keeps former members and disabled plugins unchecked despite saved grants', () => {
    expect(permissionAccessRows({ ...input, accounts: [member('former', { currentManagedGroupMember: false })],
      explicitIdentityIds: ['former'] })[0]).toMatchObject({ allowed: false, explicit: true, editable: false });
    expect(permissionAccessRows({ ...input, pluginEnabled: false, accounts: [member('a')],
      explicitIdentityIds: ['a'] })[0]).toMatchObject({ allowed: false, source: 'Plugin disabled in these Shared Settings' });
  });

  it('ignores retired bot administrator records and honors declared role permissions', () => {
    const rows = permissionAccessRows({ ...input, allowScopeMembers: false, accounts: [
      member('admin', { actorHasBotAdminAccessPlane: true }),
      member('role', { rolePermissions: [{ action: input.action, effect: 'ALLOW' }] }),
      member('unrelated', { rolePermissions: [{ action: 'another.permission', effect: 'ALLOW' }] })
    ] });
    expect(rows.map(row => row.allowed)).toEqual([false, true, false]);
  });

  it('shows a plugin role grant as inherited access to its own action', () => {
    const action = 'plugin.community-admin.moderate';
    const rows = permissionAccessRows({ ...input, action, allowScopeMembers: false, accounts: [
      member('moderator', { rolePermissions: [{ action, effect: 'ALLOW', roleName: 'official.community-admin:group-admin' }] }),
      member('other', { rolePermissions: [{ action: 'plugin.community-admin.send', effect: 'ALLOW' }] })
    ] });
    expect(rows.map((row) => [row.allowed, row.inherited, row.editable])).toEqual([[false, true, false], [false, false, true]]);
  });
});
