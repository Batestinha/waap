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
    expect(mutationCompletionError({ status: 'failed', reason: 'Runtime refused action.' })).toBe('Runtime refused action.');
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

  it('allows native control mutation envelopes to surface structured failures in the UI', () => {
    expect(mutationCompletionError({
      controlId: 'native.group.admins.demote',
      chatId: 'group@g.us',
      status: 'failed',
      result: {
        chatId: 'group@g.us',
        controlId: 'native.group.admins.demote',
        status: 'failed',
        failedCount: 1,
        results: [{
          participantWid: 'user@c.us',
          status: 'failed',
          message: 'Participant is still a group admin after demote.'
        }]
      }
    })).toBeNull();
  });

  it('accepts queued native control operation receipts', () => {
    expect(mutationCompletionError({
      controlId: 'group.dismantle',
      chatId: 'group@g.us',
      status: 'queued',
      result: {
        operationId: 'native-control-operation',
        controlId: 'group.dismantle',
        chatId: 'group@g.us',
        status: 'queued'
      }
    })).toBeNull();
  });

  it('formats blocked scope deletes with cleanup blockers', () => {
    expect(mutationCompletionError({
      deleted: false,
      scopeId: 'scope-1',
      blockers: {
        children: 1,
        groups: 2,
        pluginInstances: 0,
        roleAssignments: 1,
        actionRateLimits: 1,
        chatArchivePolicies: 1
      },
      deletedScopeIds: []
    })).toBe('Could not delete Shared Settings (scope-1). Related data remains: children=1, groups=2, role assignments=1, action rate limits=1, chat archive policies=1.');
  });
});
