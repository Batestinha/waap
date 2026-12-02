import { describe, expect, it } from 'vitest';
import type { StructuredListLayout } from '../../../../../../packages/plugin-sdk/src/structured-list';
import { listPermissions, rebaseItems } from './StructuredListEditor';

const layout = { kind: 'structured-list.v1', item: { idPath: 'id', labelPath: 'label', noun: 'Profile', newItem: {} },
  sections: [{ title: 'Profile', fields: [{ path: 'createPermission', label: 'Who may create these', kind: 'permission', action: 'x.create.{suffix|id}', memberAccessPath: 'open' }] }]
} as unknown as StructuredListLayout;

describe('permissions carried by list items', () => {
  it('gives one entry per permission, joining items that share it', () => {
    const rows = listPermissions(layout, [{ id: 'a', label: 'A', suffix: 'shared', open: true }, { id: 'b', label: 'B', suffix: 'shared' }, { id: 'c', label: 'C' }]);
    expect(rows.map(row => [row.action, row.title])).toEqual([['x.create.shared', 'A, B · Who may create these'], ['x.create.c', 'C · Who may create these']]);
    expect(rows[0]?.members.map(member => [member.id, member.allowed])).toEqual([['a', true], ['b', false]]);
  });
  it('keeps unsaved edits and takes changes saved elsewhere', () => {
    const before = [{ id: 'a', label: 'A', open: false }, { id: 'b', label: 'B' }];
    expect(rebaseItems([{ id: 'a', label: 'New', open: false }, { id: 'b', label: 'B' }], before, [{ id: 'a', label: 'A', open: true }], 'id'))
      .toEqual([{ id: 'a', label: 'New', open: true }]);
    expect(rebaseItems(before, before, [{ id: 'a', label: 'A', open: true }, { id: 'c', label: 'C' }], 'id')).toEqual([{ id: 'a', label: 'A', open: true }, { id: 'c', label: 'C' }]);
  });
});
