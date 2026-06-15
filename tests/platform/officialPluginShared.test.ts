import { describe, expect, it } from 'vitest';
import { groupPluginCommand, requireScopeId } from '../../src/platform/plugins/official/shared';

describe('official plugin command helpers', () => {
  it('adds explicit scope target support to group plugin commands', () => {
    expect(groupPluginCommand('official.test').targets).toEqual([
      { kind: 'scope', flag: ['scope', 'scope-id'], fallback: 'current_scope' }
    ]);
  });

  it('prefers resolved scope targets over current context scope', () => {
    expect(requireScopeId({
      scopeId: 'scope-current',
      targets: {
        scope: { kind: 'scope', name: 'scope', id: 'scope-explicit', source: 'flag' }
      }
    } as never)).toBe('scope-explicit');
  });
});
