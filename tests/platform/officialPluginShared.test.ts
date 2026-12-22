import { describe, expect, it } from 'vitest';
import { groupPluginCommand, requireUnitId } from '../../src/plugins/official/shared';

describe('official plugin command helpers', () => {
  it('adds explicit scope target support to group plugin commands', () => {
    expect(groupPluginCommand('official.test').targets).toEqual([
      { kind: 'unit', flag: ['unit', 'unit-id'], fallback: 'current_unit' }
    ]);
  });

  it('uses the authorized unit before the flag and falls back to the resolved target', () => {
    expect(requireUnitId({
      unitId: 'scope-current',
      targets: {
        unit: { kind: 'unit', name: 'unit', id: 'scope-explicit', source: 'flag' }
      }
    } as never)).toBe('scope-current');
    expect(requireUnitId({ targets: { unit: { id: 'scope-explicit' } } } as never)).toBe('scope-explicit');
  });
});
