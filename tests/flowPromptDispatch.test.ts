import { PollSelectionRule } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { FlowEngine, type FlowPromptLock } from '../src/adminBot/flows/flowEngine';
import { MockTransportAdapter } from '../src/platform/transport/transportTypes';

describe('FlowEngine prompt lock dispatch', () => {
  it('dispatches locks to handlers registered for the lock purpose', async () => {
    const transport = new MockTransportAdapter();
    const engine = new FlowEngine(transport);
    const observed: string[] = [];

    engine.registerPromptHandler('example.approve', (lock, activeTransport) => {
      expect(activeTransport).toBe(transport);
      observed.push(`${lock.purpose}:${lock.subjectId}`);
    });

    await expect(engine.dispatchPromptLock(lockFor('example.approve'), transport)).resolves.toBe(true);
    expect(observed).toEqual(['example.approve:subject-1']);
  });

  it('returns false when no handler is registered for the lock purpose', async () => {
    const transport = new MockTransportAdapter();
    const engine = new FlowEngine(transport);

    await expect(engine.dispatchPromptLock(lockFor('unknown.purpose'), transport)).resolves.toBe(false);
  });

  it('supports multiple handlers for one purpose and ignores explicit false results', async () => {
    const engine = new FlowEngine(new MockTransportAdapter());
    const observed: string[] = [];

    engine.registerPromptHandler('owner.onboarding', () => false);
    engine.registerPromptHandler('owner.onboarding', () => {
      observed.push('handled');
    });

    await expect(engine.dispatchPromptLock(lockFor('owner.onboarding'))).resolves.toBe(true);
    expect(observed).toEqual(['handled']);
  });

  it('rejects blank handler purposes', () => {
    const engine = new FlowEngine(new MockTransportAdapter());

    expect(() => engine.registerPromptHandler(' ', () => undefined)).toThrow('FlowPrompt lock handler purpose is required.');
  });
});

function lockFor(purpose: string): FlowPromptLock {
  return {
    flowPromptId: 'flow-prompt-1',
    purpose,
    subjectType: 'ExampleSubject',
    subjectId: 'subject-1',
    voterWid: 'owner@c.us',
    selectedOptions: [{ id: 'approve', label: 'Approve', number: 1 }],
    selectionRule: PollSelectionRule.SINGLE
  };
}
