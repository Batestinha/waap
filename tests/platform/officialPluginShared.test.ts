import { describe, expect, it } from 'vitest';
import { groupPluginCommand, requireUnitId } from '../../src/plugins/official/shared';

describe('official plugin command helpers', () => {
  it('adds explicit scope target support to group plugin commands', () => {
    expect(groupPluginCommand('official.test').targets).toEqual([
      { kind: 'unit', flag: ['unit', 'unit-id'], fallback: 'current_unit' }
    ]);
  });

  it('prefers resolved scope targets over current context scope', () => {
    expect(requireUnitId({
      unitId: 'scope-current',
      targets: {
        scope: { kind: 'unit', name: 'unit', id: 'scope-explicit', source: 'flag' }
      }
    } as never)).toBe('scope-explicit');
  });
});
