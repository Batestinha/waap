import { describe, expect, it } from 'vitest';
import { mutationCompletionError } from '../src/platform/operatorConsole/client/src/api/client';

describe('operator console mutation result validation', () => {
  it('accepts completed mutation payloads', () => {
    expect(mutationCompletionError(undefined)).toBeNull();
    expect(mutationCompletionError({ ok: true })).toBeNull();
    expect(mutationCompletionError({ deletePending: true })).toBeNull();
  });

  it('rejects explicit non-completion payloads', () => {
    expect(mutationCompletionError({ ok: false, error: 'Mutation blocked.' })).toBe('Mutation blocked.');
    expect(mutationCompletionError({ completed: false })).toBe('Action was not completed.');
    expect(mutationCompletionError({ saved: false })).toBe('Save did not complete.');
    expect(mutationCompletionError({ changed: false })).toBe('Change did not complete.');
  });

  it('rejects non-completion inside action result wrappers', () => {
    expect(mutationCompletionError({
      ok: true,
      actionId: 'compose.bot.start',
      result: {
        ok: false,
        completed: false,
        error: 'Mutation blocked by operator-console browser soak; no backend state changed.'
      }
    })).toBe('Mutation blocked by operator-console browser soak; no backend state changed.');
  });

  it('formats blocked scope deletes with cleanup blockers', () => {
    expect(mutationCompletionError({
      deleted: false,
      scopeId: 'scope-1',
      blockers: {
        children: 1,
        groups: 2,
        pluginInstances: 0,
        roleAssignments: 1
      },
      deletedScopeIds: []
    })).toBe('Scope scope-1 was not deleted. Select the required cleanup options for: children=1, groups=2, role assignments=1.');
  });
});
