import { describe, expect, it } from 'vitest';
import type { StructuredListLayout } from '../packages/plugin-sdk/src/structured-list';
import { listPermissions, rebaseItems } from '../src/platform/operatorConsole/client/src/builders/structuredList/model';

const sections: StructuredListLayout['sections'] = [{ title: 'Access', fields: [
    { path: 'start', label: 'Start', kind: 'permission', action: 'demo.start.{permission}', memberAccessPath: 'access.open' },
    { path: 'close', label: 'Close', kind: 'permission', action: 'demo.close' }
  ] }];
const layout = {
  kind: 'structured-list.v1',
  item: { idPath: 'id', labelPath: 'name', noun: 'Profile', newItem: {} },
  sections,
  view: { kind: 'form', sections }
} satisfies StructuredListLayout;

describe('profile permission editor', () => {
  it('keeps membership decisions separate for profiles with the same name and shared action', () => {
    const rows = listPermissions(layout, [
      { id: 'a', name: 'Team', permission: 'shared', access: { open: true } },
      { id: 'b', name: 'Team', permission: 'shared', access: { open: 'true' } }
    ]);
    expect(rows.map(row => row.action)).toEqual(['demo.start.shared', 'demo.close']);
    expect(rows[0]?.members).toEqual([
      { id: 'a', label: 'Team', path: 'access.open', allowed: true },
      { id: 'b', label: 'Team', path: 'access.open', allowed: false }
    ]);
    expect(rows[1]?.members).toEqual([]);
  });

  it('keeps a pending membership change on its own profile when the saved order changes', () => {
    const before = [{ id: 'a', permission: 'one' }, { id: 'b', permission: 'two' }];
    const draft = [{ ...before[0], access: { open: true } }, before[1]!];
    const after = [before[1]!, { ...before[0], name: 'Renamed' }];
    const rows = listPermissions(layout, rebaseItems(draft, before, after, 'id'));
    expect(rows.find(row => row.action === 'demo.start.one')?.members)
      .toEqual([{ id: 'a', label: 'Renamed', path: 'access.open', allowed: true }]);
    expect(rows.find(row => row.action === 'demo.start.two')?.members[0]?.allowed).toBe(false);
  });
});
