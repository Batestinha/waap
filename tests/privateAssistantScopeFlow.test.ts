import { FlowSessionStatus, PollSelectionRule } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import type {
  FlowEngine,
  FlowPromptLock,
  FlowPromptLockHandler,
  FlowStartInput
} from '../src/adminBot/flows/flowEngine';
import type { FlowState } from '../src/adminBot/flows/flowTypes';
import {
  PrivateAssistantScopeFlow,
  PRIVATE_ASSISTANT_SCOPE_FLOW_TYPE
} from '../src/runtime/accountRuntime/privateAssistantScopeFlow';
import { testMessageActor } from './identityAddressTestDouble';
import type { NormalizedMessage } from './support/transportTypes';

describe('PrivateAssistantScopeFlow', () => {
  it('uses the shared scope disambiguation step for an ambiguous assistant request', async () => {
    const harness = flowHarness();
    const flow = new PrivateAssistantScopeFlow(harness.engine, vi.fn(), translate);

    await flow.start({
      message: message(),
      actor: testMessageActor('person@c.us'),
      text: 'What events are coming up?',
      question: 'Which group?',
      failedText: 'Assistant failed.',
      choices: [
        { id: 'scope-a:a@g.us', scopeId: 'scope-a', label: 'Community A' },
        { id: 'scope-b:b@g.us', scopeId: 'scope-b', label: 'Community B' }
      ],
      t: translate
    });

    const start = harness.startFlow.mock.calls[0]![0];
    expect(start.definition.scopeDisambiguation).toMatchObject({
      stepId: 'scope',
      selection: 'single'
    });
    expect(start.definition.steps.scope?.optionsForState?.({
      currentStepId: 'scope',
      history: [],
      data: start.initialData!
    })).toEqual([
      { label: 'Community A', value: 'scope-a:a@g.us' },
      { label: 'Community B', value: 'scope-b:b@g.us' }
    ]);
  });

  it('durably claims a completed selection before resuming the original text', async () => {
    const harness = flowHarness(completedState());
    const execute = vi.fn(async () => undefined);
    new PrivateAssistantScopeFlow(harness.engine, execute, translate);

    await expect(harness.handler?.(lock(), undefined as never)).resolves.toBe(true);

    expect(harness.acknowledgePromptLock).toHaveBeenCalledWith('prompt-1');
    expect(harness.acknowledgePromptLock.mock.invocationCallOrder[0])
      .toBeLessThan(execute.mock.invocationCallOrder[0]!);
    expect(execute).toHaveBeenCalledWith({
      message: expect.objectContaining({
        id: 'message-1',
        body: 'What events are coming up?',
        timestamp: new Date('2026-08-23T10:00:00.000Z')
      }),
      actor: expect.objectContaining({ wid: 'person@c.us' }),
      text: 'What events are coming up?',
      targetId: 'scope-b:b@g.us',
      scopeId: 'scope-b'
    });
  });
});

function flowHarness(state?: FlowState) {
  let handler: FlowPromptLockHandler | undefined;
  const startFlow = vi.fn(async (_input: FlowStartInput) => ({ flowSessionId: 'flow-1' }));
  const acknowledgePromptLock = vi.fn(async () => true);
  const engine = {
    register: vi.fn(),
    registerPromptHandler: vi.fn((_purpose: string, value: FlowPromptLockHandler) => {
      handler = value;
    }),
    startFlow,
    getSessionSnapshot: vi.fn(async () => state ? ({
      id: 'flow-1',
      flowType: PRIVATE_ASSISTANT_SCOPE_FLOW_TYPE,
      status: FlowSessionStatus.COMPLETED,
      chatId: 'person@c.us',
      identityId: 'identity:person@c.us',
      state,
      expiresAt: new Date('2026-08-23T10:10:00.000Z')
    }) : undefined),
    acknowledgePromptLock
  } as unknown as FlowEngine;
  return {
    engine,
    startFlow,
    acknowledgePromptLock,
    get handler() { return handler; }
  };
}

function completedState(): FlowState {
  return {
    currentStepId: 'scope',
    history: ['scope'],
    data: {
      pending: {
        text: 'What events are coming up?',
        question: 'Which group?',
        failedText: 'Assistant failed.',
        choices: [
          { id: 'scope-a:a@g.us', scopeId: 'scope-a', label: 'Community A' },
          { id: 'scope-b:b@g.us', scopeId: 'scope-b', label: 'Community B' }
        ],
        actor: testMessageActor('person@c.us'),
        message: {
          ...message(),
          timestamp: '2026-08-23T10:00:00.000Z'
        }
      },
      scope: ['scope-b:b@g.us']
    }
  };
}

function lock(): FlowPromptLock {
  return {
    flowPromptId: 'prompt-1',
    purpose: `flow.${PRIVATE_ASSISTANT_SCOPE_FLOW_TYPE}.scope`,
    flowSessionId: 'flow-1',
    stepId: 'scope',
    voterIdentityId: 'identity:person@c.us',
    voterWid: 'person@c.us',
    selectedOptions: [{
      id: 'scope-b:b@g.us',
      label: 'Community B',
      number: 2
    }],
    selectionRule: PollSelectionRule.SINGLE
  };
}

function message(): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: 'person@c.us',
    authorWid: 'person@c.us',
    senderWid: 'person@c.us',
    fromMe: false,
    timestamp: new Date('2026-08-23T10:00:00.000Z'),
    type: 'chat',
    body: 'What events are coming up?',
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'private'
  };
}

function translate(key: string): string {
  return key === 'official.nl-assistant.privateTargetQuestion' ? 'Which group?' : key;
}
