import { describe, expect, it, vi } from 'vitest';
import { FlowSessionStatus, PollSelectionRule } from '@prisma/client';
import { parseCommand } from '../src/adminBot/router/commandParser';
import {
  PrivateManagedTargetFlow,
  PRIVATE_MANAGED_TARGET_FLOW_TYPE
} from '../src/adminBot/router/privateManagedTargetFlow';
import type { FlowEngine, FlowPromptLock } from '../src/adminBot/flows/flowEngine';
import type { FlowDefinition } from '../src/adminBot/flows/flowTypes';
import { MockTransportAdapter, type NormalizedMessage } from '../src/platform/transport/transportTypes';

describe('PrivateManagedTargetFlow', () => {
  it('persists the command and resumes it from a selected target after restart', async () => {
    const first = flowEngineStub();
    const firstExecute = vi.fn();
    const flow = new PrivateManagedTargetFlow(first.engine, firstExecute, translate);
    const command = parseCommand('/event');
    if (!command) {
      throw new Error('expected command');
    }

    await flow.start({
      message: message(),
      actor: {
        wid: 'owner@c.us',
        aliases: ['owner@c.us', 'owner@lid'],
        fromMe: false
      },
      command,
      selection: {
        choices: [
          { id: 'community-a@g.us', label: 'Community A' },
          { id: 'community-b@g.us', label: 'Community B' }
        ]
      },
      t: translate
    });

    const startInput = first.startFlow.mock.calls[0]?.[0];
    expect(startInput).toMatchObject({
      definition: {
        flowType: PRIVATE_MANAGED_TARGET_FLOW_TYPE,
        completionReply: false,
        steps: {
          target: {
            kind: 'choice',
            presentation: 'text',
            privateOnly: true
          }
        }
      },
      message: expect.objectContaining({ body: '/event' }),
      initialData: {
        pending: {
          commandBody: '/event',
          question: 'Which target for /event?',
          choices: [
            { id: 'community-a@g.us', label: 'Community A' },
            { id: 'community-b@g.us', label: 'Community B' }
          ]
        }
      }
    });
    const definition = startInput?.definition as FlowDefinition;
    const state = {
      currentStepId: 'target',
      history: ['target'],
      data: {
        ...(startInput?.initialData ?? {}),
        target: ['community-b@g.us']
      }
    };
    expect(definition.steps.target?.optionsForState?.(state)).toEqual([
      { label: 'Community A', value: 'community-a@g.us' },
      { label: 'Community B', value: 'community-b@g.us' }
    ]);

    const restarted = flowEngineStub({
      id: 'flow-session-1',
      flowType: PRIVATE_MANAGED_TARGET_FLOW_TYPE,
      status: FlowSessionStatus.COMPLETED,
      chatId: 'owner@c.us',
      identityId: 'owner@c.us',
      state,
      expiresAt: new Date('2026-07-27T15:30:00.000Z')
    });
    const execute = vi.fn().mockResolvedValue(undefined);
    new PrivateManagedTargetFlow(restarted.engine, execute, translate);

    await restarted.promptHandler?.(promptLock(), new MockTransportAdapter());

    expect(execute).toHaveBeenCalledWith({
      message: expect.objectContaining({
        id: 'message-1',
        body: '/event',
        timestamp: new Date('2026-07-27T15:00:00.000Z')
      }),
      actor: {
        wid: 'owner@c.us',
        aliases: ['owner@c.us', 'owner@lid'],
        fromMe: false
      },
      command: expect.objectContaining({
        namespace: 'event',
        rawBody: '/event'
      }),
      privateManagedTargetId: 'community-b@g.us'
    });
    expect(firstExecute).not.toHaveBeenCalled();
  });
});

function flowEngineStub(snapshot?: Awaited<ReturnType<FlowEngine['getSessionSnapshot']>>) {
  let definition: FlowDefinition | undefined;
  let promptHandler: ((lock: FlowPromptLock, transport: MockTransportAdapter) => Promise<boolean | void> | boolean | void) | undefined;
  const startFlow = vi.fn().mockResolvedValue({ flowSessionId: 'flow-session-1' });
  const engine = {
    register: vi.fn((candidate: FlowDefinition) => {
      definition = candidate;
    }),
    registerPromptHandler: vi.fn((_purpose: string, handler: typeof promptHandler) => {
      promptHandler = handler;
    }),
    startFlow,
    getSessionSnapshot: vi.fn().mockResolvedValue(snapshot)
  } as unknown as FlowEngine;
  return {
    engine,
    startFlow,
    get definition() {
      return definition;
    },
    get promptHandler() {
      return promptHandler;
    }
  };
}

function promptLock(): FlowPromptLock {
  return {
    flowPromptId: 'flow-prompt-1',
    purpose: `flow.${PRIVATE_MANAGED_TARGET_FLOW_TYPE}.target`,
    flowSessionId: 'flow-session-1',
    stepId: 'target',
    subjectType: 'FlowSession',
    subjectId: 'flow-session-1',
    voterWid: 'owner@c.us',
    selectedOptions: [{
      id: 'option-2',
      label: 'Community B',
      number: 2
    }],
    selectionRule: PollSelectionRule.SINGLE
  };
}

function translate(key: string, params?: Record<string, unknown>): string {
  if (key === 'core.guard.privateManagedTargetQuestion') {
    return `Which target for ${params?.command}?`;
  }
  if (key === 'core.router.commandFailed') {
    return 'Command failed.';
  }
  return key;
}

function message(): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: 'owner@c.us',
    authorWid: 'owner@c.us',
    senderWid: 'owner@c.us',
    senderDisplayName: 'Owner',
    fromMe: false,
    timestamp: new Date('2026-07-27T15:00:00.000Z'),
    type: 'chat',
    body: '/event',
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'private'
  };
}
