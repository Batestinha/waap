import { PollSelectionRule } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { DecisionPollLockDispatcher } from '../src/features/decisionPolls/decisionPollLockDispatcher';
import type { DecisionPollLock } from '../src/features/decisionPolls/decisionPollManager';
import { MockTransportAdapter } from '../src/wa/transportTypes';

describe('DecisionPollLockDispatcher', () => {
  it('dispatches locks to handlers registered for the lock purpose', async () => {
    const dispatcher = new DecisionPollLockDispatcher();
    const transport = new MockTransportAdapter();
    const observed: string[] = [];

    dispatcher.register('gallery.approve_upload', (lock, activeTransport) => {
      expect(activeTransport).toBe(transport);
      observed.push(`${lock.purpose}:${lock.subjectId}`);
    });

    await expect(dispatcher.dispatch(lockFor('gallery.approve_upload'), transport)).resolves.toBe(true);
    expect(observed).toEqual(['gallery.approve_upload:subject-1']);
  });

  it('returns false when no handler is registered for the lock purpose', async () => {
    const dispatcher = new DecisionPollLockDispatcher();

    await expect(dispatcher.dispatch(lockFor('unknown.purpose'), new MockTransportAdapter())).resolves.toBe(false);
  });

  it('supports multiple handlers for one purpose and ignores explicit false results', async () => {
    const dispatcher = new DecisionPollLockDispatcher();
    const observed: string[] = [];

    dispatcher.register('owner.onboarding', () => false);
    dispatcher.register('owner.onboarding', () => {
      observed.push('handled');
    });

    await expect(dispatcher.dispatch(lockFor('owner.onboarding'), new MockTransportAdapter())).resolves.toBe(true);
    expect(observed).toEqual(['handled']);
  });

  it('rejects blank handler purposes', () => {
    const dispatcher = new DecisionPollLockDispatcher();

    expect(() => dispatcher.register(' ', () => undefined)).toThrow('DecisionPoll lock handler purpose is required.');
  });
});

function lockFor(purpose: string): DecisionPollLock {
  return {
    decisionPollId: 'decision-poll-1',
    purpose,
    subjectType: 'ExampleSubject',
    subjectId: 'subject-1',
    voterWid: 'owner@c.us',
    selectedOptions: [{ id: 'approve', label: 'Approve', number: 1 }],
    selectionRule: PollSelectionRule.SINGLE
  };
}
