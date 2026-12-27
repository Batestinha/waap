import { liveInput, type LiveInput } from '../src/platform/whatsapp/editedInput';
import { commandConversationExecution } from '../src/adminBot/router/commandConversation';
import { commandConversationDatabase } from './support/commandConversationDatabase';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ChatContext, FlowPromptStatus, FlowSessionStatus, Prisma } from '@prisma/client';
import { isDeepStrictEqual } from 'node:util';
import { FlowEngine, resolveFlowStepInput } from '../src/adminBot/flows/flowEngine';
import type { FlowDefinition, FlowState } from '../src/adminBot/flows/flowTypes';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { IdentityAddressTestDouble, testMessageActor } from './identityAddressTestDouble';
import { initializeFlowNavigationData, resolveFlowStepInputForEngine } from '../packages/plugin-sdk/src/flow-input';
import { previewAssistantFlow } from '../packages/plugin-sdk/src/flow-preview';

const t = (key: string, params?: Record<string, unknown>) => {
  if (key === 'core.flow.startHelp') return 'To leave this guided setup before it finishes, send /cancel.';
  if (key === 'core.flow.cancelled') return 'Flow cancelled.';
  if (key === 'core.flow.expired') return 'Flow expired localized.';
  if (key === 'core.flow.definitionMissing') return 'Flow definition missing localized.';
  if (key === 'core.flow.alreadyAtFirstStep') return 'Already at the first step.';
  if (key === 'core.flow.noActive') return 'There is no active flow.';
  if (key === 'core.flow.backChoice') return 'Go back';
  if (key === 'core.flow.textHelp') return 'Reply with your answer, /cancel, or /stop.';
  if (key === 'core.flow.textHelpWithBack') return 'Reply with your answer, /back, /cancel, or /stop.';
  if (key === 'core.flow.confirmHelp') return 'Reply CONFIRM, /cancel, or /stop.';
  if (key === 'core.flow.confirmHelpWithBack') return 'Reply CONFIRM, /back, /cancel, or /stop.';
  if (key === 'core.flow.confirmRequired') return 'Reply CONFIRM to continue.';
  if (key === 'core.flow.confirmRequiredWithBack') return 'Reply CONFIRM to continue, or /back to return.';
  if (key === 'core.flow.choice.instruction.poll') return 'Vote for one option in the poll above. Your first valid choice is final. You can also reply with the option number.';
  if (key === 'core.flow.choice.instruction.single.group') return `Reply to this message with one number, for example ${params?.example}.`;
  if (key === 'core.flow.choice.instruction.multiple.private') return `Send between ${params?.min} and ${params?.max} numbers in one message, for example ${params?.example}.`;
  if (key === 'core.flow.choice.unrecognized') return 'I did not recognize that choice.';
  if (key === 'core.flow.choice.ambiguousLabel') return 'More than one option has that label. Use the option number instead.';
  if (key === 'core.flow.unknownNextStep') return `Unknown next step ${params?.stepId}.`;
  if (key === 'core.flow.choice.outOfRange') return `Out-of-range choice(s): ${params?.choices}.`;
  if (key === 'core.flow.choice.minSelections') return `Select at least ${params?.count} option(s).`;
  if (key === 'core.flow.choice.maxSelections') return `Select at most ${params?.count} option(s).`;
  if (key === 'core.flow.choice.noneProvided') return 'No choice provided.';
  return key;
};

const definition: FlowDefinition = {
  flowType: 'test.flow',
  t,
  initialStepId: 'menu',
  context: 'either',
  timeoutMinutes: 10,
  steps: {
    menu: {
      id: 'menu',
      kind: 'choice',
      prompt: 'Choose:',
      options: [
        { label: 'A', value: 'a' },
        { label: 'B', value: 'b' }
      ],
      nextStepId: 'confirm'
    },
    confirm: {
      id: 'confirm',
      kind: 'confirmation',
      prompt: 'Confirm?'
    }
  }
};

const state: FlowState = { currentStepId: 'menu', history: [], data: {} };

afterEach(() => {
  vi.useRealTimers();
});

describe('flow step resolution', () => {
  it('revises the linked answer, discards dependent answers and rejects an obsolete checkpoint', async () => {
    const f = createChoiceFlowEngineFixture();
    const flow: FlowDefinition = { ...definition, initialStepId: 'name', steps: {
      ...definition.steps, name: { id: 'name', kind: 'text', prompt: 'Where?', nextStepId: 'menu' }
    } };
    await f.engine.startFlow({ definition: flow, message: message('/start') });
    const first: LiveInput = { id: '1', token: 'first', route: 'consumed', actorId: f.session.identityId };
    const next: LiveInput = { ...first, token: 'second', id: '2' };
    await liveInput.run(first, () => f.engine.handleFlowInput(message('Sintra'), 'Sintra'));
    await liveInput.run(next, () => f.engine.handleFlowInput(message('A'), 'A'));
    expect(f.session.stateJson.currentStepId).toBe('confirm');
    const edited: LiveInput = { ...first, token: 'corrected', previous: first };
    expect(await liveInput.run(edited, () => f.engine.correctAnswer(message('Lisboa'), {}, first))).toBe(true);
    expect(f.session.stateJson.currentStepId).toBe('menu');
    expect(f.session.stateJson.data.name).toBe('Lisboa');
    expect(f.session.stateJson.data.menu).toBeUndefined();
    expect(await liveInput.run(edited, () => f.engine.correctAnswer(message('2'), {}, next))).toBe(false);
  });

  it('returns the localized validation error for an edit and keeps the original available for another edit', async () => {
    const f = createChoiceFlowEngineFixture();
    const reply = 'Não consegui interpretar a data.';
    const flow: FlowDefinition = { ...definition, initialStepId: 'date', steps: {
      ...definition.steps, date: { id: 'date', kind: 'text', prompt: 'Que dia?', nextStepId: 'menu',
        resolveInput: ({ input, state }) => {
          if (input === 'Quarta às 13h00') return { status: 'use-value', value: input };
          if (input === '13h00') return { status: 'error', reply: 'Confirmar?',
            state: { ...state, data: { ...state.data, pending: input } } };
          return { status: 'error', reply };
        } }
    } };
    await f.engine.startFlow({ definition: flow, message: message('/start') });
    const first: LiveInput = { id: '1', token: 'first', route: 'consumed', actorId: f.session.identityId };
    await liveInput.run(first, () => f.engine.handleFlowInput(message('???'), '???'));
    const before = structuredClone(f.session.stateJson);
    const correct = (text: string, previous: LiveInput) => liveInput.run({ ...first, token: text, previous },
      () => f.engine.correctAnswer(message(text), {}, previous));
    expect(await correct('Quarta às 25h00', first)).toEqual({ reply });
    expect(await correct('13h00', first)).toBe(false);
    expect(f.session.stateJson).toEqual(before);
    expect(await correct('Quarta às 13h00', first)).toBe(true);
    expect(f.session.stateJson.data.date).toBe('Quarta às 13h00');
    expect(f.session.stateJson.currentStepId).toBe('menu');
    expect(await correct('???', first)).toBe(false);
  });

  it('replaces a typed choice while confirmation is pending without confirming it', async () => {
    const f = createChoiceFlowEngineFixture();
    await f.engine.startFlow({ definition, message: message('/start') });
    const first: LiveInput = { id: '1', token: 'first', route: 'consumed', actorId: f.session.identityId };
    await liveInput.run(first, () => f.engine.handleFlowInput(message('1'), '1'));
    const edit = { ...first, token: 'second', previous: first };
    expect(await liveInput.run(edit, () => f.engine.correctAnswer(message('2'), {}, first))).toBe(true);
    expect(f.session.stateJson.data.menu).toEqual(['b']);
    expect(f.session.stateJson.currentStepId).toBe('confirm');
    expect(f.session.status).toBe('ACTIVE');
  });

  it('opens single-destination menus on entry and after a choice, keeping Back on the previous visible menu', async () => {
    const fixture = createChoiceFlowEngineFixture();
    const link = { kind: 'choice' as const, prompt: 'Open submenu', navigation: { singleOption: 'open-submenu' as const },
      options: [{ label: 'Open', value: 'open' }] };
    const flow: FlowDefinition = { ...definition, initialStepId: 'root', steps: {
      root: { ...link, id: 'root', nextStepId: 'menu' },
      menu: { ...definition.steps.menu!, navigation: link.navigation, nextStepId: 'sub' },
      sub: { ...link, id: 'sub', nextStepIdByValue: { open: 'details' } },
      details: { ...link, id: 'details', nextStepId: 'confirm' },
      confirm: definition.steps.confirm!
    } };
    expect(previewAssistantFlow(flow).current?.field).toBe('menu');
    expect(previewAssistantFlow(flow, { menu: '1' }).current?.field).toBe('confirm');
    await fixture.engine.startFlow({ definition: flow, message: message('/start') });
    expect(fixture.session.stateJson.currentStepId).toBe('menu');
    await fixture.engine.handleFlowInput(message('1'), '1');
    expect(fixture.session.stateJson).toMatchObject({
      currentStepId: 'confirm', history: ['menu'], navigationStack: [{ stepId: 'menu' }]
    });
    expect(fixture.session.status).toBe('ACTIVE');
    expect(fixture.flowPrompts).toHaveLength(1);
    await fixture.engine.handleBackCommand(message('/back'));
    expect(fixture.session.stateJson.currentStepId).toBe('menu');
  });

  it('keeps terminal, ordinary, optional and multi-select single choices explicit', () => {
    const menu = { ...definition.steps.menu!, options: [{ label: 'Apply', value: 'apply' }] };
    const navigation = { singleOption: 'open-submenu' as const };
    for (const step of [menu, { ...menu, navigation, nextStepId: undefined },
      { ...menu, navigation: { ...navigation, skip: 'unreserved-symbols' as const } },
      { ...menu, navigation, maxSelections: 2 }, { ...menu, navigation, nextStepId: 'menu' }]) {
      const flow = { ...definition, steps: { ...definition.steps, menu: step } };
      expect(previewAssistantFlow(flow).current?.field).toBe('menu');
    }
  });

  it('moves a brief workflow to PM on its third question and publishes its result to the invocation group', async () => {
    const fixture = createChoiceFlowEngineFixture();
    const flow: FlowDefinition = { flowType: 'test.brief', t, context: 'either', timeoutMinutes: 10,
      interactionPolicy: { kind: 'brief', conversationAudience: 'requester', resultAudience: 'invoking_chat' },
      initialStepId: 'one', completionReply: 'Shared result', steps: {
        one: { id: 'one', kind: 'text', prompt: 'First?', nextStepId: 'two' },
        two: { id: 'two', kind: 'text', prompt: 'Second?', nextStepId: 'three' },
        three: { id: 'three', kind: 'text', prompt: 'Third?' }
      } };
    const group = { chatId: 'group@g.us', context: 'group' as const };
    await fixture.engine.startFlow({ definition: flow, message: message('/brief', group) });
    await fixture.engine.handleFlowInput(message('first answer', group), 'first answer');
    expect(fixture.session.chatId).toBe('group@g.us');
    await fixture.engine.handleFlowInput(message('second answer', group), 'second answer');
    expect(fixture.session.chatId).toBe('owner@c.us');
    const sent = fixture.transport.sentMessages;
    const notice = sent.findIndex(item => (item.payload as { text?: string }).text === 'core.conversation.continuePrivate');
    const privateQuestion = sent.findIndex(item => item.chatId === 'owner@c.us');
    expect(notice).toBeGreaterThanOrEqual(0);
    expect(privateQuestion).toBeGreaterThan(notice);
    await fixture.engine.handleFlowInput(message('third answer'), 'third answer');
    expect(fixture.session.status).toBe(FlowSessionStatus.COMPLETED);
    expect(fixture.transport.sentMessages.at(-1)).toMatchObject({ chatId: 'group@g.us', payload: { text: 'Shared result' } });
    expect(fixture.session.stateJson.data).toMatchObject({ one: 'first answer', two: 'second answer', three: 'third answer' });
  });

  it('announces a guided workflow before its first private preface or question', async () => {
    const fixture = createChoiceFlowEngineFixture();
    const flow: FlowDefinition = { ...definition,
      interactionPolicy: { kind: 'guided', conversationAudience: 'requester', resultAudience: 'requester' } };
    await fixture.engine.startFlow({ definition: flow, message: message('/guided', { chatId: 'group@g.us', context: 'group' }),
      initialPromptPreface: 'Personal setup' });
    expect(fixture.transport.sentMessages[0]).toMatchObject({ chatId: 'group@g.us', payload: { text: 'core.conversation.continuePrivate' } });
    expect(fixture.transport.sentMessages.slice(1).every(item => item.chatId === 'owner@c.us')).toBe(true);
    expect(fixture.session.originChatId).toBe('group@g.us');
  });

  it('sends an automatic start straight to PM: nobody invoked it in its group origin, so nothing is announced there', async () => {
    // A converted community group suggestion starts from the community itself, which takes no messages at all.
    const fixture = createChoiceFlowEngineFixture();
    const addresses = (fixture.engine as unknown as { identityAddresses: IdentityAddressTestDouble }).identityAddresses;
    const actor = await addresses.resolveStableIdentity('owner@c.us');
    const flow: FlowDefinition = { ...definition,
      interactionPolicy: { kind: 'guided', conversationAudience: 'requester', resultAudience: 'requester' } };
    await fixture.engine.startFlowForIdentity({ definition: flow, actorIdentityId: actor.identityId, externalIdempotencyKey: 'suggestion-1',
      origin: { chatId: 'community@g.us', context: 'group' }, initialPromptPreface: 'Your suggestion was declined' });
    expect(fixture.transport.sentMessages.length).toBeGreaterThan(0);
    expect(fixture.transport.sentMessages.every(item => item.chatId === 'owner@c.us')).toBe(true);
    expect(fixture.session.originChatId).toBe('community@g.us');
    expect(fixture.session.stateJson.promptDelivery).toMatchObject({ status: 'delivered' });
  });

  it('keeps a group-only flow in the group under a declared guided command conversation', async () => {
    const fixture = createChoiceFlowEngineFixture();
    const conversation = { id: 'guided-command', runtimeBindingId: 'runtime', actorIdentityId: 'owner',
      originChatId: 'group@g.us', originContext: 'group' as const, originMessageId: 'invocation',
      requesterChatId: 'owner@c.us', policy: { kind: 'guided', conversationAudience: 'requester', resultAudience: 'requester' } as const };
    const groupOnly: FlowDefinition = { ...definition, context: 'group',
      interactionPolicy: { kind: 'guided', conversationAudience: 'requester', resultAudience: 'requester' } };
    await commandConversationExecution.run(conversation, () => fixture.engine.startFlow({ definition: groupOnly,
      message: message('/group create', { chatId: 'group@g.us', context: 'group' }) }));
    expect(fixture.session.chatId).toBe('group@g.us');
    expect(fixture.session.commandConversationId ?? null).toBeNull();
    expect(fixture.transport.sentMessages.every(item => item.chatId === 'group@g.us')).toBe(true);
    expect(fixture.transport.sentMessages.some(item => (item.payload as { text?: string }).text === 'core.conversation.continuePrivate')).toBe(false);
  });

  it.each(['/skip', '.', '-', '🙂'])('skips an eligible delivered choice using %s', async (input) => {
    const fixture = createChoiceFlowEngineFixture();
    const flow: FlowDefinition = { ...definition, navigationControls: true, steps: {
      ...definition.steps, menu: { ...definition.steps.menu!, minSelections: 0, navigation: { skip: 'unreserved-symbols' } }
    } };
    await fixture.engine.startFlow({ definition: flow, message: message('/start') });
    await fixture.engine.handleFlowInput(message(input), input);
    expect(fixture.session.stateJson.currentStepId).toBe('confirm');
    expect(fixture.session.stateJson.data.menu).toEqual([]);
    expect(fixture.flowPrompts[0].status).toBe('CANCELLED');
  });

  it('keeps unavailable controls and ambiguous symbolic choices on the current step', async () => {
    const fixture = createChoiceFlowEngineFixture();
    const flow: FlowDefinition = { ...definition, navigationControls: true, steps: {
      ...definition.steps, menu: { ...definition.steps.menu!, navigation: { skip: 'unreserved-symbols' },
        options: [{ label: '.', value: 'first' }, { label: '.', value: 'second' }] }
    } };
    await fixture.engine.startFlow({ definition: flow, message: message('/start') });
    for (const input of ['=', '/keep', '.', '', 'hello']) {
      await fixture.engine.handleFlowInput(message(input), input);
      expect(fixture.session.stateJson.currentStepId).toBe('menu');
      expect(fixture.flowPrompts[0].status).toBe('OPEN');
    }
    const required: FlowDefinition = { ...flow, steps: { ...flow.steps, menu: { ...flow.steps.menu!, navigation: {} } } };
    expect(resolveFlowStepInput(required, state, '/skip')).toMatchObject({ status: 'error', state });
  });

  it('lets declared symbolic labels and aliases take precedence over optional skipping', async () => {
    for (const input of ['.', '-']) {
      const fixture = createChoiceFlowEngineFixture();
      const flow: FlowDefinition = { ...definition, navigationControls: true, steps: { ...definition.steps,
        menu: { ...definition.steps.menu!, navigation: { skip: 'unreserved-symbols' }, options: [{ label: '.', replyAliases: ['-'], value: 'claimed' }] }
      } };
      await fixture.engine.startFlow({ definition: flow, message: message('/start') });
      await fixture.engine.handleFlowInput(message(input), input);
      expect(fixture.session.stateJson.data.menu).toEqual(['claimed']);
    }
  });

  it('restores an original omission after an edit and serializing the session', async () => {
    const fixture = createChoiceFlowEngineFixture();
    const flow: FlowDefinition = { ...definition, navigationControls: true, steps: { ...definition.steps,
      menu: { ...definition.steps.menu!, navigation: { skip: 'unreserved-symbols', keep: { value: [], label: 'Unset' } } }
    } };
    await fixture.engine.startFlow({ definition: flow, message: message('/start') });
    await fixture.engine.handleFlowInput(message('1'), '1');
    await fixture.engine.handleFlowInput(message('/back'), '/back');
    fixture.session.stateJson = JSON.parse(JSON.stringify(fixture.session.stateJson));
    flow.steps.menu!.navigation!.keep = { value: ['b'], label: 'Changed configuration' };
    await fixture.engine.handleFlowInput(message('/keep'), '/keep');
    expect(fixture.session.stateJson.data.menu).toEqual([]);
  });

  it('revalidates kept text asynchronously and keeps the original snapshot immutable', async () => {
    const validate = vi.fn(async ({ input }: { input: string }) => ({ status: 'error' as const, reply: `Unavailable: ${input}` }));
    const flow: FlowDefinition = { ...definition, navigationControls: true, initialStepId: 'text', steps: {
      text: { id: 'text', kind: 'text', prompt: 'Date', navigation: { keep: { value: '2026-07-18', label: '18 July' } }, resolveInputAsync: validate }
    } };
    const data = initializeFlowNavigationData(flow, { text: '2026-08-01' });
    const inputState = { currentStepId: 'text', history: [], data };
    flow.steps.text!.navigation!.keep!.value = '2026-08-03';
    expect(await resolveFlowStepInputForEngine(flow, inputState, '=')).toMatchObject({ status: 'error', state: inputState, reply: 'Unavailable: 2026-07-18' });
    expect(validate).toHaveBeenCalledOnce();
    expect(inputState.data.text).toBe('2026-08-01');
  });

  it('reopens a delivered choice when keeping fails validation, without invoking its business handler', async () => {
    const fixture = createChoiceFlowEngineFixture();
    const handler = vi.fn(async () => true);
    const flow: FlowDefinition = { ...definition, navigationControls: true, steps: { ...definition.steps,
      menu: { ...definition.steps.menu!, navigation: { keep: { value: ['b'], label: 'B' } },
        resolveKeptInput: () => ({ status: 'error', reply: 'That original answer is no longer valid.' }) }
    } };
    fixture.engine.registerPromptHandler(`flow.${flow.flowType}.menu`, handler);
    await fixture.engine.startFlow({ definition: flow, message: message('/start') });
    await fixture.engine.handleFlowInput(message('='), '=');
    expect(fixture.session.stateJson.currentStepId).toBe('menu');
    expect(fixture.session.stateJson.history).toEqual([]);
    expect(fixture.flowPrompts[0].status).toBe('CANCELLED');
    expect(fixture.flowPrompts.at(-1).status).toBe('OPEN');
    expect(handler).not.toHaveBeenCalled();
    await fixture.engine.handleFlowInput(message('1'), '1');
    expect(fixture.session.stateJson.currentStepId).toBe('confirm');
  });

  it('routes using the newly recorded answer without mutating the prior state', () => {
    const nextStepIdForState = vi.fn((answered: FlowState) => Array.isArray(answered.data.menu) && answered.data.menu[0] === 'a' ? 'confirm' : undefined);
    const branching: FlowDefinition = {
      ...definition,
      steps: { ...definition.steps, menu: { ...definition.steps.menu!, nextStepIdForState } }
    };
    const continued = resolveFlowStepInput(branching, state, '1');
    expect(continued.status).toBe('continue');
    expect(continued.state.currentStepId).toBe('confirm');
    expect(nextStepIdForState).toHaveBeenCalledWith(expect.objectContaining({ data: { menu: ['a'] } }));
    expect(state.data).toEqual({});
    expect(resolveFlowStepInput(branching, state, '2').status).toBe('complete');
  });

  it('resolves menu choices and advances', () => {
    const result = resolveFlowStepInput(definition, state, '1');
    expect(result.status).toBe('continue');
    if (result.status === 'continue') {
      expect(result.state.currentStepId).toBe('confirm');
      expect(result.state.data.menu).toEqual(['a']);
      expect(result.state.navigationStack).toEqual([{
        stepId: 'menu',
        priorValuePresent: false
      }]);
      expect(result.state.history).toEqual(['menu']);
    }
  });

  it('handles confirmation completion', () => {
    const result = resolveFlowStepInput(definition, { currentStepId: 'confirm', history: ['menu'], data: {} }, 'CONFIRM');
    expect(result.status).toBe('complete');
  });

  it('supports only exact slash flow controls', () => {
    expect(resolveFlowStepInput(definition, { currentStepId: 'confirm', history: ['menu'], data: {} }, 'back').status).toBe('error');
    expect(resolveFlowStepInput(definition, { currentStepId: 'confirm', history: ['menu'], data: {} }, '/back').status).toBe('back');
    expect(resolveFlowStepInput(definition, state, '/cancel').status).toBe('cancelled');
    expect(resolveFlowStepInput(definition, state, '/stop').status).toBe('cancelled');
    expect(resolveFlowStepInput(definition, state, 'cancel').status).toBe('error');
  });

  it('recognizes flow controls before answer-context restrictions', () => {
    const restricted: FlowDefinition = {
      ...definition,
      initialStepId: 'restricted',
      steps: {
        restricted: {
          id: 'restricted',
          kind: 'text',
          prompt: 'Private answer',
          privateOnly: true
        }
      }
    };
    const restrictedState: FlowState = {
      currentStepId: 'restricted',
      history: [],
      data: {},
      navigationStack: [{ stepId: 'menu', priorValuePresent: false }]
    };
    const groupMessage = message('/back', { context: 'group', chatId: 'group@g.us' });

    expect(resolveFlowStepInput(restricted, restrictedState, '/back', groupMessage).status).toBe('back');
    expect(resolveFlowStepInput(restricted, restrictedState, '/cancel', groupMessage).status).toBe('cancelled');
    expect(resolveFlowStepInput(restricted, restrictedState, 'answer', groupMessage).status).toBe('error');
  });

  it('starts a durable navigation path only after an older state advances', () => {
    const oldState: FlowState = {
      currentStepId: 'menu',
      history: ['historical-step'],
      data: { menu: ['old'] }
    };
    const result = resolveFlowStepInput(definition, oldState, '2');

    expect(result).toMatchObject({
      status: 'continue',
      state: {
        history: ['historical-step', 'menu'],
        navigationStack: [{
          stepId: 'menu',
          priorValuePresent: true,
          priorValue: ['old']
        }]
      }
    });
  });

  it('branches choice steps by selected value', () => {
    const result = resolveFlowStepInput({
      ...definition,
      steps: {
        menu: {
          ...definition.steps.menu!,
          nextStepId: 'confirm',
          nextStepIdByValue: { b: 'skip' }
        },
        confirm: definition.steps.confirm!,
        skip: {
          id: 'skip',
          kind: 'text',
          prompt: 'Skipped'
        }
      }
    }, state, '2');

    expect(result.status).toBe('continue');
    if (result.status === 'continue') {
      expect(result.state.currentStepId).toBe('skip');
      expect(result.state.data.menu).toEqual(['b']);
    }
  });

  it('resolves state-derived choice options', () => {
    const dynamicDefinition: FlowDefinition = {
      ...definition,
      steps: {
        menu: {
          id: 'menu',
          kind: 'choice',
          prompt: 'Choose:',
          optionsForState: (current) => (
            Array.isArray(current.data.targets) ? current.data.targets : []
          ).map((target) => {
            const row = target as { id: string; label: string };
            return { label: row.label, value: row.id };
          })
        }
      }
    };
    const dynamicState: FlowState = {
      currentStepId: 'menu',
      history: [],
      data: {
        targets: [
          { id: 'scope-a', label: 'Community A' },
          { id: 'scope-b', label: 'Community B' }
        ]
      }
    };

    expect(resolveFlowStepInput(dynamicDefinition, dynamicState, '2')).toMatchObject({
      status: 'complete',
      state: {
        data: {
          menu: ['scope-b']
        }
      }
    });
  });

  it('lets text steps normalize input before advancing', () => {
    const result = resolveFlowStepInput({
      ...definition,
      initialStepId: 'text',
      steps: {
        text: {
          id: 'text',
          kind: 'text',
          prompt: 'Text',
          nextStepId: 'confirm',
          resolveInput: ({ input }) => input === 'bad'
            ? { status: 'error', reply: 'Try again.' }
            : { status: 'use-value', value: input.toUpperCase() }
        },
        confirm: definition.steps.confirm!
      }
    }, { currentStepId: 'text', history: [], data: {} }, 'ok');

    expect(result.status).toBe('continue');
    if (result.status === 'continue') {
      expect(result.state.currentStepId).toBe('confirm');
      expect(result.state.data.text).toBe('OK');
    }
    expect(resolveFlowStepInput({
      ...definition,
      initialStepId: 'text',
      steps: {
        text: {
          id: 'text',
          kind: 'text',
          prompt: 'Text',
          resolveInput: () => ({ status: 'error', reply: 'Try again.' })
        }
      }
    }, { currentStepId: 'text', history: [], data: {} }, 'bad')).toMatchObject({
      status: 'error',
      reply: 'Try again.'
    });
  });

  it('lets symbol-only skips validate and normalize their stored value', () => {
    const optionalDefinition: FlowDefinition = {
      ...definition,
      initialStepId: 'optional',
      steps: {
        optional: {
          id: 'optional',
          kind: 'text',
          prompt: 'Optional',
          nextStepId: 'confirm',
          skipOnSymbolInput: true,
          resolveSkippedInput: ({ state: current }) => current.data.allowSkip === true
            ? { status: 'use-value', value: 'default-value' }
            : { status: 'error', reply: 'Cannot skip this value.' }
        },
        confirm: definition.steps.confirm!
      }
    };

    expect(resolveFlowStepInput(optionalDefinition, {
      currentStepId: 'optional',
      history: [],
      data: {}
    }, '-')).toMatchObject({
      status: 'error',
      reply: 'Cannot skip this value.'
    });
    expect(resolveFlowStepInput(optionalDefinition, {
      currentStepId: 'optional',
      history: [],
      data: { allowSkip: true }
    }, '---')).toMatchObject({
      status: 'continue',
      state: {
        currentStepId: 'confirm',
        data: {
          allowSkip: true,
          optional: 'default-value'
        }
      }
    });
  });

  it('presents a private multi-choice FlowEngine step as submitted numbered text', async () => {
    const fixture = createChoiceFlowEngineFixture();
    const choiceDefinition: FlowDefinition = {
      ...definition,
      steps: {
        menu: {
          ...definition.steps.menu!,
          options: [
            { label: 'A', description: 'First choice.', value: 'a' },
            { label: 'B', value: 'b' },
            { label: 'C', value: 'c' }
          ],
          minSelections: 1,
          maxSelections: 2
        }
      }
    };

    await fixture.engine.startFlow({
      definition: choiceDefinition,
      message: message('/choose')
    });

    expect(fixture.transport.sentMessages).toMatchObject([
      {
        chatId: 'owner@c.us',
        kind: 'text',
        payload: { text: 'Choose:' }
      },
      {
        chatId: 'owner@c.us',
        kind: 'text',
        payload: { text: '*1. A*\nFirst choice.\n\n*2. B*\n\n*3. C*' }
      }
    ]);
    expect(fixture.transport.sentMessages.some((sent) => sent.kind === 'poll')).toBe(false);
  });

  it('presents a group FlowEngine choice as numbered text regardless of its one eligible voter', async () => {
    const fixture = createChoiceFlowEngineFixture();

    await fixture.engine.startFlow({
      definition,
      message: message('/choose', {
        chatId: 'group@g.us',
        authorWid: 'owner@c.us',
        senderWid: 'owner@c.us',
        context: 'group'
      })
    });

    expect(fixture.transport.sentMessages).toMatchObject([
      {
        chatId: 'group@g.us',
        kind: 'text',
        payload: { text: 'Choose:' }
      },
      {
        chatId: 'group@g.us',
        kind: 'text',
        payload: { text: '*1*) A\n*2*) B' }
      }
    ]);
    expect(fixture.transport.sentMessages.some((sent) => sent.kind === 'poll')).toBe(false);

    await expect(fixture.engine.observeQuotedReply({
      quotedMessageId: mockMessageId('group@g.us', 'mock-text-2'),
      voterWid: 'participant@c.us',
      body: '1',
      transport: fixture.transport
    })).resolves.toEqual({
      handled: true,
      locked: false,
      reason: 'ineligible_voter'
    });
  });

  it('applies the same private-poll policy to direct promptChoice calls', async () => {
    const fixture = createChoiceFlowEngineFixture();

    await fixture.engine.promptChoice({
      purpose: 'test.direct-choice',
      question: 'Choose directly:',
      options: ['A', 'B'],
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us']
    });

    expect(fixture.transport.sentMessages).toMatchObject([
      {
        chatId: 'owner@c.us',
        kind: 'poll',
        payload: {
          question: 'Choose directly:',
          options: ['1) A', '2) B']
        }
      }
    ]);
  });

  it('does not append generic start guidance to a choice flow', async () => {
    const fixture = createChoiceFlowEngineFixture();
    const initialT = (key: string) => key === 'core.flow.startHelp'
      ? 'Para sair deste fluxo, envia /cancel.'
      : key;

    await fixture.engine.startFlow({
      definition,
      initialPromptTranslator: initialT,
      message: message('/choose'),
      unitId: 'scope-pt'
    });

    expect(fixture.transport.sentMessages.some((sent) => sent.kind === 'text'
      && (sent.payload as { text: string }).text.includes('/cancel'))).toBe(false);
    expect(fixture.transport.sentMessages).toContainEqual(expect.objectContaining({
      kind: 'poll',
      payload: expect.objectContaining({ question: 'Choose:' })
    }));
  });

  it('starts with the caller\'s preface, not blank lines, when the translator has no start help', async () => {
    const fixture = createChoiceFlowEngineFixture();
    await fixture.engine.startFlow({
      definition,
      initialPromptTranslator: (key: string) => key === 'core.flow.startHelp' ? '' : key,
      initialPromptPreface: 'Your suggestion was declined',
      message: message('/choose'),
      unitId: 'scope-pt'
    });
    expect(fixture.transport.sentMessages[0]).toMatchObject({ kind: 'text', payload: { text: 'Your suggestion was declined' } });
  });

  it('does not repeat start guidance when a later step is a choice', async () => {
    const fixture = createChoiceFlowEngineFixture();
    const laterChoiceDefinition: FlowDefinition = {
      ...definition,
      initialStepId: 'confirm',
      steps: {
        confirm: {
          id: 'confirm',
          kind: 'confirmation',
          prompt: 'Confirm?',
          nextStepId: 'menu'
        },
        menu: definition.steps.menu!
      }
    };

    await fixture.engine.startFlow({
      definition: laterChoiceDefinition,
      message: message('/choose')
    });
    await fixture.engine.handleFlowInput(message('CONFIRM'), 'CONFIRM');

    const sentTexts = fixture.transport.sentMessages
      .filter((sent) => sent.kind === 'text')
      .map((sent) => (sent.payload as { text: string }).text);
    expect(sentTexts.filter((text) => text.includes('guided setup'))).toHaveLength(0);
    expect(sentTexts.filter((text) => text.includes('/cancel'))).toHaveLength(0);
  });

  it('sends the configured text and confirmation prompts without generic help suffixes', async () => {
    for (const kind of ['text', 'confirmation'] as const) {
      const fixture = createChoiceFlowEngineFixture();
      await fixture.engine.startFlow({
        definition: {
          ...definition,
          flowType: `test.${kind}-start`,
          initialStepId: 'start',
          steps: {
            start: { id: 'start', kind, prompt: 'Answer:' }
          }
        },
        message: message('/start')
      });

      const sentTexts = fixture.transport.sentMessages
        .filter((sent) => sent.kind === 'text')
        .map((sent) => (sent.payload as { text: string }).text);
      expect(sentTexts).toEqual(['Answer:']);
      expect(sentTexts[0]).not.toMatch(/\/cancel|\/stop/);
    }
  });

  it('rewinds repeatedly, restores prior values, and keeps history append-only', async () => {
    const fixture = createChoiceFlowEngineFixture();
    const textFlow: FlowDefinition = {
      ...definition,
      flowType: 'test.back-text',
      initialStepId: 'first',
      steps: {
        first: { id: 'first', kind: 'text', prompt: 'First?', nextStepId: 'second' },
        second: { id: 'second', kind: 'text', prompt: 'Second?', nextStepId: 'third' },
        third: { id: 'third', kind: 'text', prompt: 'Third?' }
      }
    };

    await fixture.engine.startFlow({
      definition: textFlow,
      message: message('/start'),
      initialData: { first: 'original first', second: 'original second' }
    });
    expect((fixture.session.stateJson as FlowState).navigationStack).toEqual([]);
    expect(lastSentText(fixture.transport)).toBe('First?');

    await fixture.engine.handleFlowInput(message('new first'), 'new first');
    expect(lastSentText(fixture.transport)).toBe('Second?');
    await fixture.engine.handleFlowInput(message('new second'), 'new second');
    const historyBeforeBack = [...(fixture.session.stateJson as FlowState).history];

    await fixture.engine.handleBackCommand(message('/back'));
    expect(fixture.session.stateJson).toMatchObject({
      currentStepId: 'second',
      history: historyBeforeBack,
      data: { first: 'new first', second: 'original second' },
      navigationStack: [{
        stepId: 'first',
        priorValuePresent: true,
        priorValue: 'original first'
      }]
    });

    await fixture.engine.handleFlowInput(message('/BACK'), ' /BACK ');
    expect(fixture.session.stateJson).toMatchObject({
      currentStepId: 'first',
      history: historyBeforeBack,
      data: { first: 'original first', second: 'original second' },
      navigationStack: []
    });
    expect(lastSentText(fixture.transport)).not.toContain('/back');

    await expect(fixture.engine.handleBackCommand(message('/back'))).resolves.toBe(true);
    expect(lastSentText(fixture.transport)).toBe('Already at the first step.');

    await fixture.engine.handleFlowInput(message('back'), 'back');
    expect((fixture.session.stateJson as FlowState).data.first).toBe('back');
  });

  it('treats history-only persisted states as a hard Back boundary', async () => {
    const fixture = createChoiceFlowEngineFixture();
    const textFlow: FlowDefinition = {
      ...definition,
      flowType: 'test.back-old-state',
      initialStepId: 'first',
      steps: {
        first: { id: 'first', kind: 'text', prompt: 'First?', nextStepId: 'second' },
        second: { id: 'second', kind: 'text', prompt: 'Second?' }
      }
    };
    await fixture.engine.startFlow({ definition: textFlow, message: message('/start') });
    await fixture.engine.handleFlowInput(message('answer'), 'answer');
    delete fixture.session.stateJson.navigationStack;

    await fixture.engine.handleFlowInput(message('/back'), '/back');

    expect(fixture.session.stateJson.currentStepId).toBe('second');
    expect(fixture.session.stateJson.history).toEqual(['first']);
    expect(fixture.session.stateJson).not.toHaveProperty('navigationStack');
    expect(lastSentText(fixture.transport)).toBe('Already at the first step.');
  });

  it('keeps seeded start history while leaving Back at the new session root', async () => {
    const fixture = createChoiceFlowEngineFixture();
    const textFlow: FlowDefinition = {
      ...definition,
      flowType: 'test.back-seeded-history',
      initialStepId: 'first',
      steps: {
        first: { id: 'first', kind: 'text', prompt: 'First?' }
      }
    };
    await fixture.engine.startFlow({
      definition: textFlow,
      message: message('/start'),
      initialHistory: ['caller-seeded-step']
    });

    expect(fixture.session.stateJson).toMatchObject({
      history: ['caller-seeded-step'],
      navigationStack: []
    });
    await fixture.engine.handleBackCommand(message('/back'));
    expect(fixture.session.stateJson.currentStepId).toBe('first');
    expect(lastSentText(fixture.transport)).toBe('Already at the first step.');
  });

  it('consumes exact Back with localized feedback when no flow is active', async () => {
    const transport = new MockTransportAdapter();
    const engine = new FlowEngine(
      transport,
      { flowSession: { findMany: vi.fn(async () => []) } } as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble()
    );
    const localized = (key: string) => key === 'core.flow.noActive' ? 'Nenhum fluxo ativo.' : key;

    await expect(engine.handleBackCommand(message('/BACK'), { t: localized })).resolves.toBe(true);
    await expect(engine.handleBackCommand(message('back'), { t: localized })).resolves.toBe(false);
    expect(transport.sentMessages).toContainEqual(expect.objectContaining({
      chatId: 'owner@c.us',
      payload: expect.objectContaining({ text: 'Nenhum fluxo ativo.' })
    }));
  });

  it('applies Back to the exact session selected by its single lookup', async () => {
    const fixture = createChoiceFlowEngineFixture();
    const textFlow: FlowDefinition = {
      ...definition,
      flowType: 'test.back-exact-session',
      initialStepId: 'first',
      steps: {
        first: { id: 'first', kind: 'text', prompt: 'First?', nextStepId: 'second' },
        second: { id: 'second', kind: 'text', prompt: 'Second?' }
      }
    };
    await fixture.engine.startFlow({ definition: textFlow, message: message('/start') });
    await fixture.engine.handleFlowInput(message('answer'), 'answer');
    const selectedSession = fixture.session;
    const newerSession = {
      ...structuredClone(selectedSession),
      id: 'flow-session-newer',
      stateJson: {
        ...(selectedSession.stateJson as FlowState),
        data: { first: 'newer session value' }
      }
    };
    const findMany = vi.fn()
      .mockResolvedValueOnce([selectedSession])
      .mockResolvedValue([newerSession]);
    fixture.db.flowSession.findMany = findMany;

    await fixture.engine.handleBackCommand(message('/back'));

    expect(findMany).toHaveBeenCalledTimes(1);
    expect(fixture.session.stateJson.currentStepId).toBe('first');
    expect(newerSession.stateJson.currentStepId).toBe('second');
  });

  it('offers Go back first while preserving stable business ids and branching', async () => {
    const fixture = createChoiceFlowEngineFixture();
    const choiceFlow: FlowDefinition = {
      ...definition,
      flowType: 'test.back-choice-branch',
      initialStepId: 'confirm',
      steps: {
        confirm: { id: 'confirm', kind: 'confirmation', prompt: 'Confirm?', nextStepId: 'menu' },
        menu: {
          id: 'menu',
          kind: 'choice',
          prompt: 'Choose:',
          options: [
            { label: 'A', value: 'a' },
            { label: 'B', value: 'b' }
          ],
          nextStepIdByValue: { b: 'branched' }
        },
        branched: { id: 'branched', kind: 'text', prompt: 'Branched?' }
      }
    };

    await fixture.engine.startFlow({ definition: choiceFlow, message: message('/start') });
    await fixture.engine.handleFlowInput(message('CONFIRM'), 'CONFIRM');

    const prompt = fixture.flowPrompts.at(-1);
    expect(prompt.optionsJson).toEqual([
      expect.objectContaining({
        id: 'core-flow-control-back',
        number: 1,
        control: 'back',
        exclusive: true,
        suppressLockNotice: true
      }),
      expect.objectContaining({ id: 'option-1', number: 2, label: 'A' }),
      expect.objectContaining({ id: 'option-2', number: 3, label: 'B' })
    ]);
    expect(fixture.menuOptions).toEqual([
      expect.objectContaining({
        optionNumber: 1,
        label: 'Go back',
        valueJson: { id: 'core-flow-control-back', control: 'back' }
      }),
      expect.objectContaining({ optionNumber: 2, valueJson: 'a' }),
      expect.objectContaining({ optionNumber: 3, valueJson: 'b' })
    ]);

    await fixture.engine.handleFlowInput(message('3'), '3');
    expect(fixture.session.stateJson).toMatchObject({
      currentStepId: 'branched',
      data: { menu: ['b'] }
    });
  });

  it('keeps saved answers through delivered menus, numbered choices and Back', async () => {
    const fixture = createChoiceFlowEngineFixture();
    const flow: FlowDefinition = {
      ...definition, navigationControls: true, initialStepId: 'date',
      steps: {
        date: { id: 'date', kind: 'text', prompt: 'Date', nextStepId: 'style',
          navigation: { keep: { value: '2026-07-18', label: '18 July' } } },
        style: { id: 'style', kind: 'choice', prompt: 'Style', backOptionPosition: 'last', nextStepId: 'confirm',
          options: [{ label: 'Sport', value: 'sport' }, { label: 'Trad', value: 'trad' }],
          navigation: { keep: { value: ['trad'], label: 'Trad' } } },
        confirm: { id: 'confirm', kind: 'choice', prompt: 'Confirm?', backOptionPosition: 'last', options: [{ label: 'Yes', value: true }] }
      }
    };
    await fixture.engine.startFlow({ definition: flow, message: message('/edit') });
    await fixture.engine.handleFlowInput(message('='), '=');
    expect(fixture.session.stateJson.currentStepId).toBe('style');
    expect(fixture.flowPrompts.at(-1)?.optionsJson).toEqual([
      expect.objectContaining({ id: 'option-1', number: 1, label: 'Sport' }),
      expect.objectContaining({ id: 'option-2', number: 2, label: 'Trad' }),
      expect.objectContaining({ id: 'core-flow-control-keep', number: 3, control: 'keep', replyAliases: ['/keep', '='] }),
      expect.objectContaining({ id: 'core-flow-control-back', number: 4, control: 'back' })
    ]);
    expect(fixture.menuOptions).toEqual([
      expect.objectContaining({ optionNumber: 1, valueJson: 'sport' }),
      expect.objectContaining({ optionNumber: 2, valueJson: 'trad' }),
      expect.objectContaining({ optionNumber: 3, valueJson: { id: 'core-flow-control-keep', control: 'keep' } }),
      expect.objectContaining({ optionNumber: 4, valueJson: { id: 'core-flow-control-back', control: 'back' } })
    ]);
    await fixture.engine.handleFlowInput(message('4'), '4');
    expect(fixture.session.stateJson.currentStepId).toBe('date');
    await fixture.engine.handleFlowInput(message('='), '=');
    expect(fixture.session.stateJson.currentStepId).toBe('style');
    await fixture.engine.handleFlowInput(message('1'), '1');
    expect(fixture.session.stateJson.data['style']).toEqual(['sport']);
    await fixture.engine.handleFlowInput(message('/back'), '/back');
    expect(fixture.session.stateJson.currentStepId).toBe('style');
    await fixture.engine.handleFlowInput(message('='), '=');
    expect(fixture.session.stateJson.currentStepId).toBe('confirm');
    expect(fixture.flowPrompts.at(-1)?.optionsJson[0]).toMatchObject({ number: 1, label: 'Yes' });
    await fixture.engine.handleFlowInput(message('='), '=');
    expect(fixture.session.status).toBe(FlowSessionStatus.ACTIVE);
    await fixture.engine.handleFlowInput(message('1'), '1');
    expect(fixture.session.status).toBe(FlowSessionStatus.COMPLETED);
    expect(fixture.session.stateJson.data).toMatchObject({ date: '2026-07-18', style: ['trad'] });
  });

  it('consumes a locked Go back control without invoking business handlers', async () => {
    const fixture = createChoiceFlowEngineFixture();
    const handler = vi.fn(async () => true);
    const flowType = 'test.back-choice-handler';
    fixture.engine.registerPromptHandler(`flow.${flowType}.menu`, handler);
    const choiceFlow: FlowDefinition = {
      ...definition,
      flowType,
      initialStepId: 'confirm',
      steps: {
        confirm: { id: 'confirm', kind: 'confirmation', prompt: 'Confirm?', nextStepId: 'menu' },
        menu: definition.steps.menu!
      }
    };

    await fixture.engine.startFlow({ definition: choiceFlow, message: message('/start') });
    await fixture.engine.handleFlowInput(message('CONFIRM'), 'CONFIRM');
    await fixture.engine.handleFlowInput(message('1'), '1');

    expect(handler).not.toHaveBeenCalled();
    expect(fixture.flowPrompts.at(-1)?.status).toBe('CANCELLED');
    expect(fixture.session.stateJson).toMatchObject({
      currentStepId: 'confirm',
      history: ['confirm'],
      navigationStack: []
    });
  });

  it('accepts slash Back against the exact pending choice prompt without delivery completion', async () => {
    const fixture = createChoiceFlowEngineFixture();
    const choiceFlow: FlowDefinition = {
      ...definition,
      flowType: 'test.back-pending-choice',
      initialStepId: 'confirm',
      steps: {
        confirm: { id: 'confirm', kind: 'confirmation', prompt: 'Confirm?', nextStepId: 'menu' },
        menu: definition.steps.menu!
      }
    };
    await fixture.engine.startFlow({ definition: choiceFlow, message: message('/start') });
    await fixture.engine.handleFlowInput(message('CONFIRM'), 'CONFIRM');
    const prompt = fixture.flowPrompts.at(-1)!;
    prompt.status = 'PENDING_DELIVERY';
    prompt.deliveryCompletedAt = null;

    await fixture.engine.handleBackCommand(message('/back'));

    expect(prompt.status).toBe('CANCELLED');
    expect(fixture.session.stateJson).toMatchObject({
      currentStepId: 'confirm',
      navigationStack: []
    });
  });

  it('rolls back locked Go back when the atomic menu projection fails', async () => {
    const fixture = createChoiceFlowEngineFixture();
    const choiceFlow: FlowDefinition = {
      ...definition,
      flowType: 'test.back-rollback',
      initialStepId: 'confirm',
      steps: {
        confirm: { id: 'confirm', kind: 'confirmation', prompt: 'Confirm?', nextStepId: 'menu' },
        menu: definition.steps.menu!
      }
    };
    await fixture.engine.startFlow({ definition: choiceFlow, message: message('/start') });
    await fixture.engine.handleFlowInput(message('CONFIRM'), 'CONFIRM');
    const stateBeforeBack = structuredClone(fixture.session.stateJson);
    fixture.db.menuOption.deleteMany = vi.fn(async () => {
      throw new Error('menu projection failed');
    });

    await expect(fixture.engine.handleFlowInput(message('1'), '1'))
      .rejects.toThrow('menu projection failed');

    expect(fixture.session.stateJson).toEqual(stateBeforeBack);
    expect(fixture.flowPrompts.at(-1)?.status).toBe('LOCKED');
  });

  it('recovers the rewound prompt after delivery fails post-commit', async () => {
    const fixture = createChoiceFlowEngineFixture();
    const choiceFlow: FlowDefinition = {
      ...definition,
      flowType: 'test.back-delivery-recovery',
      initialStepId: 'confirm',
      steps: {
        confirm: { id: 'confirm', kind: 'confirmation', prompt: 'Confirm?', nextStepId: 'menu' },
        menu: definition.steps.menu!
      }
    };
    await fixture.engine.startFlow({ definition: choiceFlow, message: message('/start') });
    await fixture.engine.handleFlowInput(message('CONFIRM'), 'CONFIRM');
    const sendText = fixture.transport.sendText.bind(fixture.transport);
    let failRewoundPrompt = true;
    vi.spyOn(fixture.transport, 'sendText').mockImplementation(async (...args) => {
      if (failRewoundPrompt && args[1].startsWith('Confirm?')) {
        failRewoundPrompt = false;
        throw new Error('transport interrupted');
      }
      return sendText(...args);
    });

    await expect(fixture.engine.handleFlowInput(message('1'), '1'))
      .rejects.toThrow('transport interrupted');
    expect(fixture.flowPrompts.at(-1)?.status).toBe('CANCELLED');
    expect((fixture.session.stateJson as FlowState).currentStepId).toBe('confirm');
    expect((fixture.session.stateJson as FlowState).promptDelivery?.status).toBe('dispatching');

    await expect(fixture.engine.ensureSessionStepPromptDelivered(fixture.session.id)).resolves.toBe(true);
    expect((fixture.session.stateJson as FlowState).promptDelivery?.status).toBe('delivered');
  });

  it('consumes expired active sessions and sends the catalog expiry text', async () => {
    const transport = new MockTransportAdapter();
    const session = {
      id: 'flow-session-1',
      runtimeBindingId: 'runtime-1',
      flowType: definition.flowType,
      status: FlowSessionStatus.ACTIVE,
      chatId: 'owner@c.us',
      identityId: 'identity:owner@c.us',
      stateJson: state,
      expiresAt: new Date('2026-07-07T12:00:00.000Z')
    };
    const db: any = {
      flowSession: {
        findMany: async () => [session],
        updateMany: async ({ data }: { data: Record<string, unknown> }) => {
          Object.assign(session, data);
          return { count: 1 };
        }
      },
      flowPrompt: {
        updateMany: async () => ({ count: 1 })
      }
    };
    db.$transaction = async (operation: (transaction: typeof db) => Promise<unknown>) => operation(db);
    const engine = new FlowEngine(
      transport,
      db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble()
    );
    engine.register(definition);

    await expect(engine.hasActiveFlow(message('Sintra'))).resolves.toBe(true);
    await engine.handleFlowInput(message('Sintra'), 'Sintra');

    expect(transport.sentMessages).toContainEqual(expect.objectContaining({
      chatId: 'owner@c.us',
      payload: expect.objectContaining({ text: 'Flow expired localized.' })
    }));
  });

  it.each(['/cancel', '/stop'] as const)('atomically cancels prompts and renders %s with the session scoped translator', async (control) => {
    const transport = new MockTransportAdapter();
    const session = {
      id: 'flow-session-1',
      runtimeBindingId: 'runtime-1',
      flowType: definition.flowType,
      status: FlowSessionStatus.ACTIVE,
      chatId: 'owner@c.us',
      identityId: 'identity:owner@c.us',
      unitId: 'scope-pt',
      stateJson: state,
      expiresAt: new Date(Date.now() + 10 * 60_000)
    };
    const cancelPrompts = vi.fn(async () => ({ count: 3 }));
    const cancelSession = vi.fn(async ({ where, data }: { where: any; data: any }) => {
      if (
        session.status !== where.status
        || (where.stateJson?.equals !== undefined
          && JSON.stringify(session.stateJson) !== JSON.stringify(where.stateJson.equals))
      ) {
        return { count: 0 };
      }
      Object.assign(session, data);
      return { count: 1 };
    });
    const db: any = {
      flowSession: {
        findMany: async () => [session],
        updateMany: cancelSession
      },
      flowPrompt: { updateMany: cancelPrompts }
    };
    db.$transaction = vi.fn(async (operation: (transaction: typeof db) => Promise<unknown>) => operation(db));
    const pt = (key: string) => key === 'core.flow.cancelled' ? 'Fluxo cancelado.' : key;
    const resolveSessionTranslator = vi.fn(async () => pt);
    const engine = new FlowEngine(
      transport,
      db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      resolveSessionTranslator,
      new IdentityAddressTestDouble()
    );
    engine.register(definition);

    await engine.handleFlowInput(message(control), control);

    expect(resolveSessionTranslator).toHaveBeenCalledWith(expect.objectContaining({
      session: expect.objectContaining({ id: 'flow-session-1', unitId: 'scope-pt' })
    }));
    expect(transport.sentMessages).toContainEqual(expect.objectContaining({
      chatId: 'owner@c.us',
      payload: expect.objectContaining({ text: 'Fluxo cancelado.' })
    }));
    expect(session.status).toBe(FlowSessionStatus.CANCELLED);
    expect(cancelSession).toHaveBeenCalledWith({
      where: {
        id: 'flow-session-1',
        runtimeBindingId: 'runtime-1',
        status: FlowSessionStatus.ACTIVE
      },
      data: { status: FlowSessionStatus.CANCELLED }
    });
    expect(cancelPrompts).toHaveBeenCalledWith({
      where: {
        flowSessionId: 'flow-session-1',
        status: { in: ['PENDING_DELIVERY', 'OPEN', 'LOCKED'] }
      },
      data: { status: 'CANCELLED' }
    });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });

  it('uses the same atomic cancellation operation from cancelActiveFlow', async () => {
    const transport = new MockTransportAdapter();
    const session = {
      id: 'flow-session-1',
      runtimeBindingId: 'runtime-1',
      flowType: definition.flowType,
      status: FlowSessionStatus.ACTIVE,
      chatId: 'owner@c.us',
      identityId: 'identity:owner@c.us',
      stateJson: state,
      expiresAt: new Date(Date.now() + 10 * 60_000)
    };
    const promptStatuses = ['PENDING_DELIVERY', 'OPEN', 'LOCKED', 'EXPIRED'];
    const cancelSession = vi.fn(async ({ where, data }: { where: any; data: any }) => {
      if (
        session.id !== where.id
        || session.runtimeBindingId !== where.runtimeBindingId
        || session.status !== where.status
        || (where.stateJson?.equals !== undefined
          && JSON.stringify(session.stateJson) !== JSON.stringify(where.stateJson.equals))
      ) {
        return { count: 0 };
      }
      Object.assign(session, data);
      return { count: 1 };
    });
    const db: any = {
      flowSession: {
        findMany: vi.fn(async () => [session]),
        updateMany: cancelSession
      },
      flowPrompt: {
        updateMany: vi.fn(async ({ where, data }: { where: any; data: any }) => {
          for (let index = 0; index < promptStatuses.length; index += 1) {
            if (where.status.in.includes(promptStatuses[index])) {
              promptStatuses[index] = data.status;
            }
          }
          return { count: 3 };
        })
      }
    };
    db.$transaction = vi.fn(async (operation: (transaction: typeof db) => Promise<unknown>) => operation(db));
    const engine = new FlowEngine(
      transport,
      db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble()
    );

    await expect(engine.cancelActiveFlow(message('/cancel'))).resolves.toMatchObject({
      id: 'flow-session-1',
      status: FlowSessionStatus.CANCELLED
    });

    expect(promptStatuses).toEqual(['CANCELLED', 'CANCELLED', 'CANCELLED', 'EXPIRED']);
    expect(cancelSession).toHaveBeenCalledWith({
      where: {
        id: 'flow-session-1',
        runtimeBindingId: 'runtime-1',
        status: FlowSessionStatus.ACTIVE
      },
      data: { status: FlowSessionStatus.CANCELLED }
    });
    expect(db.$transaction).toHaveBeenCalledTimes(1);
  });

  it('lets the requester stop an assistant-owned flow from their private chat only', async () => {
    const transport = new MockTransportAdapter();
    const session = {
      id: 'flow-session-assistant',
      runtimeBindingId: 'runtime-1',
      flowType: definition.flowType,
      status: FlowSessionStatus.ACTIVE as FlowSessionStatus,
      chatId: 'owner@c.us',
      identityId: 'identity:owner@c.us',
      stateJson: { ...state, data: { __assistantWorkflow: { runId: 'workflow-1' } } },
      expiresAt: new Date(Date.now() + 10 * 60_000)
    };
    const lookups: Array<Record<string, unknown>> = [];
    const db: any = {
      flowSession: {
        findMany: vi.fn(async ({ where }: { where: any }) => {
          lookups.push(where.stateJson);
          return 'not' in where.stateJson && session.status === FlowSessionStatus.ACTIVE ? [session] : [];
        }),
        updateMany: vi.fn(async ({ where, data }: { where: any; data: any }) => {
          if (where.id !== session.id || where.status !== session.status) return { count: 0 };
          Object.assign(session, data);
          return { count: 1 };
        })
      },
      flowPrompt: { updateMany: vi.fn(async () => ({ count: 0 })) }
    };
    db.$transaction = vi.fn(async (operation: (transaction: typeof db) => Promise<unknown>) => operation(db));
    const engine = new FlowEngine(transport, db as never, undefined, undefined, 'runtime-1', undefined, undefined,
      new IdentityAddressTestDouble());

    // In a group the assistant's flow is left to its workflow.
    await expect(engine.cancelActiveFlow(message('/cancel', { chatId: 'group@g.us', context: 'group' }))).resolves.toBeUndefined();
    expect(session.status).toBe(FlowSessionStatus.ACTIVE);
    expect(lookups).toEqual([{ path: ['data', '__assistantWorkflow'], equals: Prisma.AnyNull }]);

    // In the requester's private chat it is found after the ordinary flows.
    await expect(engine.cancelActiveFlow(message('/cancel'))).resolves.toMatchObject({
      id: 'flow-session-assistant',
      status: FlowSessionStatus.CANCELLED
    });
    expect(lookups.slice(1)).toEqual([
      { path: ['data', '__assistantWorkflow'], equals: Prisma.AnyNull },
      { path: ['data', '__assistantWorkflow'], not: Prisma.AnyNull }
    ]);
  });

  it('rolls back the session cancellation when prompt cancellation fails', async () => {
    const session = {
      id: 'flow-session-1',
      runtimeBindingId: 'runtime-1',
      flowType: definition.flowType,
      status: FlowSessionStatus.ACTIVE as FlowSessionStatus,
      chatId: 'owner@c.us',
      identityId: 'identity:owner@c.us',
      stateJson: state,
      expiresAt: new Date(Date.now() + 10 * 60_000)
    };
    const db: any = {
      flowSession: {
        findMany: vi.fn(async () => [session]),
        updateMany: vi.fn(async ({ where, data }: { where: any; data: any }) => {
          if (
            session.id !== where.id
            || session.runtimeBindingId !== where.runtimeBindingId
            || session.status !== where.status
          ) {
            return { count: 0 };
          }
          Object.assign(session, data);
          return { count: 1 };
        })
      },
      flowPrompt: {
        updateMany: vi.fn(async () => {
          throw new Error('prompt cancellation failed');
        })
      }
    };
    db.$transaction = vi.fn(async (operation: (transaction: typeof db) => Promise<unknown>) => {
      const before = structuredClone(session);
      try {
        return await operation(db);
      } catch (error) {
        Object.assign(session, before);
        throw error;
      }
    });
    const engine = new FlowEngine(
      new MockTransportAdapter(),
      db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble()
    );

    await expect(engine.cancelActiveFlow(message('/cancel')))
      .rejects.toThrow('prompt cancellation failed');

    expect(session.status).toBe(FlowSessionStatus.ACTIVE);
  });

  it.each([
    { input: 'CONFIRM', expectedStatus: 'continue' },
    { input: 'not-confirmed', expectedStatus: 'error' }
  ])('does not apply a stale $expectedStatus resolution after concurrent cancellation', async ({ input }) => {
    const transport = new MockTransportAdapter();
    const currentState: FlowState = {
      currentStepId: 'confirm',
      history: [],
      data: {}
    };
    const session = {
      id: 'flow-session-1',
      runtimeBindingId: 'runtime-1',
      flowType: definition.flowType,
      status: FlowSessionStatus.ACTIVE as FlowSessionStatus,
      chatId: 'owner@c.us',
      identityId: 'identity:owner@c.us',
      stateJson: currentState,
      expiresAt: new Date(Date.now() + 10 * 60_000)
    };
    const replaceMenuOptions = vi.fn(async () => ({ count: 0 }));
    const db = {
      flowSession: {
        findMany: vi.fn(async () => [session]),
        updateMany: vi.fn(async () => {
          session.status = FlowSessionStatus.CANCELLED;
          return { count: 0 };
        })
      },
      menuOption: {
        deleteMany: replaceMenuOptions,
        createMany: vi.fn(async () => ({ count: 0 }))
      }
    };
    const engine = new FlowEngine(
      transport,
      db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble()
    );
    engine.register({
      ...definition,
      initialStepId: 'confirm',
      steps: {
        confirm: {
          id: 'confirm',
          kind: 'confirmation',
          prompt: 'Confirm?',
          nextStepId: 'menu'
        },
        menu: definition.steps.menu!
      }
    });

    await engine.handleFlowInput(message(input), input);

    expect(session.status).toBe(FlowSessionStatus.CANCELLED);
    expect(replaceMenuOptions).not.toHaveBeenCalled();
    expect(transport.sentMessages).toEqual([]);
  });

  it('does not send an error reply when cancellation wins after the error state CAS', async () => {
    const transport = new MockTransportAdapter();
    const currentState: FlowState = {
      currentStepId: 'confirm',
      history: [],
      data: {}
    };
    const session = {
      id: 'flow-session-1',
      runtimeBindingId: 'runtime-1',
      flowType: definition.flowType,
      status: FlowSessionStatus.ACTIVE as FlowSessionStatus,
      chatId: 'owner@c.us',
      identityId: 'identity:owner@c.us',
      stateJson: currentState,
      expiresAt: new Date(Date.now() + 10 * 60_000)
    };
    let releaseExpirySchedule: (() => void) | undefined;
    const expiryScheduleGate = new Promise<void>((resolve) => {
      releaseExpirySchedule = resolve;
    });
    const queue = {
      add: vi.fn(async () => expiryScheduleGate)
    };
    const cancelPrompts = vi.fn(async () => ({ count: 0 }));
    const updateMany = vi.fn(async ({ where, data }: { where: any; data: any }) => {
      if (
        session.id !== where.id
        || session.runtimeBindingId !== where.runtimeBindingId
        || session.status !== where.status
        || (where.stateJson?.equals !== undefined
          && JSON.stringify(session.stateJson) !== JSON.stringify(where.stateJson.equals))
      ) {
        return { count: 0 };
      }
      Object.assign(session, data);
      return { count: 1 };
    });
    const db: any = {
      flowSession: {
        findMany: vi.fn(async () => session.status === FlowSessionStatus.ACTIVE ? [session] : []),
        findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (
          session.id === where.id ? session : null
        )),
        updateMany
      },
      flowPrompt: { updateMany: cancelPrompts }
    };
    db.$transaction = vi.fn(async (operation: (transaction: typeof db) => Promise<unknown>) => operation(db));
    const engine = new FlowEngine(
      transport,
      db as never,
      undefined,
      queue as never,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble()
    );
    engine.register({
      ...definition,
      initialStepId: 'confirm',
      steps: {
        confirm: {
          id: 'confirm',
          kind: 'confirmation',
          prompt: 'Confirm?'
        }
      }
    });

    const handling = engine.handleFlowInput(message('not-confirmed'), 'not-confirmed');
    await vi.waitFor(() => expect(queue.add).toHaveBeenCalledTimes(1));
    await expect(engine.cancelActiveFlow(message('/cancel'))).resolves.toMatchObject({
      status: FlowSessionStatus.CANCELLED
    });
    releaseExpirySchedule?.();
    await handling;

    expect(updateMany).toHaveBeenCalledTimes(2);
    expect(cancelPrompts).toHaveBeenCalledTimes(1);
    expect(transport.sentMessages).toEqual([]);
  });

  it('schedules a flow session expiration job when starting a flow', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-07T12:00:00.000Z'));
    const transport = new MockTransportAdapter();
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const textDefinition: FlowDefinition = {
      flowType: 'test.text-flow',
      t,
      initialStepId: 'place',
      context: 'either',
      timeoutMinutes: 10,
      steps: {
        place: {
          id: 'place',
          kind: 'text',
          prompt: 'Where?'
        }
      }
    };
    let session: any;
    const db = {
      flowSession: {
        create: async ({ data }: { data: any }) => {
          session = {
            id: 'flow-session-1',
            status: FlowSessionStatus.ACTIVE,
            ...data
          };
          return session;
        },
        findUnique: async ({ where }: { where: { id: string } }) => (
          session?.id === where.id ? session : null
        ),
        update: async ({ data }: { data: any }) => {
          Object.assign(session, data);
          return session;
        }
      },
      menuOption: {
        deleteMany: async () => ({}),
        createMany: async () => ({ count: 0 })
      }
    };
    const engine = new FlowEngine(
      transport,
      db as never,
      undefined,
      queue as never,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble()
    );

    await engine.startFlow({
      definition: textDefinition,
      message: message('/start')
    });

    expect(queue.add).toHaveBeenCalledWith(
      'flowSession.expire',
      { type: 'flowSession.expire', payload: { flowSessionId: 'flow-session-1' } },
      expect.objectContaining({
        delay: 600_000,
        jobId: 'flowSession.expire:flow-session-1:1783426200000'
      })
    );
  });

  it('expires due sessions from scheduled jobs and sends the expiry notice', async () => {
    const transport = new MockTransportAdapter();
    const updates: unknown[] = [];
    const expirePrompts = vi.fn().mockResolvedValue({ count: 1 });
    const session = {
      id: 'flow-session-1',
      runtimeBindingId: 'runtime-1',
      flowType: definition.flowType,
      status: FlowSessionStatus.ACTIVE,
      chatId: 'owner@c.us',
      identityId: 'identity:owner@c.us',
      stateJson: state,
      expiresAt: new Date('2026-07-07T12:00:00.000Z')
    };
    const db: any = {
      flowSession: {
        findUnique: async () => session,
        updateMany: async (args: { data: Record<string, unknown> }) => {
          updates.push(args.data);
          Object.assign(session, args.data);
          return { count: 1 };
        }
      },
      flowPrompt: {
        updateMany: expirePrompts
      }
    };
    db.$transaction = async (operation: (transaction: typeof db) => Promise<unknown>) => operation(db);
    const engine = new FlowEngine(
      transport,
      db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble()
    );
    engine.register(definition);

    await expect(engine.expireSessionIfDue('flow-session-1', {
      now: new Date('2026-07-07T12:31:00.000Z')
    })).resolves.toEqual({
      status: 'expired',
      flowSessionId: 'flow-session-1'
    });

    expect(updates).toContainEqual({ status: FlowSessionStatus.EXPIRED });
    expect(expirePrompts).toHaveBeenCalledWith({
      where: {
        flowSessionId: 'flow-session-1',
        status: { in: ['PENDING_DELIVERY', 'OPEN', 'LOCKED'] }
      },
      data: { status: 'EXPIRED' }
    });
    expect(transport.sentMessages).toContainEqual(expect.objectContaining({
      chatId: 'owner@c.us',
      payload: expect.objectContaining({ text: 'Flow expired localized.' })
    }));
  });

  it.each([
    ['ends an automatic flow whose first question never went out without a notice', 'suggestion-1', undefined, false],
    ['still tells someone who invoked the flow that it expired', null, undefined, true],
    ['still tells someone whose command started the flow that it expired', 'command-start-1', 'invocation', true]
  ] as const)('%s', async (_name, externalIdempotencyKey, originMessageId, noticed) => {
    // A converted community group suggestion whose question could not be delivered sent a lone "the flow expired" (12-07).
    const transport = new MockTransportAdapter();
    const conversations = commandConversationDatabase();
    const conversation = { id: 'conversation-1', runtimeBindingId: 'runtime-1', actorIdentityId: 'identity:owner@c.us',
      originChatId: 'community@g.us', originContext: 'group' as const, ...(originMessageId ? { originMessageId } : {}),
      requesterChatId: 'owner@c.us', policy: { kind: 'guided', conversationAudience: 'requester', resultAudience: 'requester' } as const };
    await conversations.commandConversation.upsert({ where: { id: conversation.id }, update: {}, create: { ...conversation,
      originContext: 'GROUP', originMessageId: originMessageId ?? null, policyJson: conversation.policy } } as never);
    const session = {
      id: 'flow-session-1', runtimeBindingId: 'runtime-1', flowType: definition.flowType, status: FlowSessionStatus.ACTIVE,
      chatId: 'owner@c.us', identityId: 'identity:owner@c.us', externalIdempotencyKey,
      commandConversationId: externalIdempotencyKey ? conversation.id : null,
      stateJson: { ...state, initialPromptDelivery: { deliveryKey: 'flow-step:1', stepId: 'menu', status: 'pending', updatedAt: '2026-07-07T11:30:00.000Z' } },
      expiresAt: new Date('2026-07-07T12:00:00.000Z')
    };
    const db: any = {
      commandConversation: conversations.commandConversation,
      flowSession: {
        findUnique: async () => session,
        updateMany: async ({ data }: { data: Record<string, unknown> }) => { Object.assign(session, data); return { count: 1 }; }
      },
      flowPrompt: { updateMany: vi.fn().mockResolvedValue({ count: 0 }) }
    };
    db.$transaction = async (operation: (transaction: typeof db) => Promise<unknown>) => operation(db);
    const engine = new FlowEngine(transport, db as never, undefined, undefined, 'runtime-1', undefined, undefined,
      new IdentityAddressTestDouble());
    engine.register(definition);

    await expect(engine.expireSessionIfDue('flow-session-1', { now: new Date('2026-07-07T12:31:00.000Z') }))
      .resolves.toEqual({ status: 'expired', flowSessionId: 'flow-session-1' });
    expect(session.status).toBe(FlowSessionStatus.EXPIRED);
    expect(transport.sentMessages.some(item => (item.payload as { text?: string }).text === 'Flow expired localized.')).toBe(noticed);
  });

  it('mentions the flow starter in a group expiry notice', async () => {
    const transport = new MockTransportAdapter();
    const session = {
      id: 'group-flow', runtimeBindingId: 'runtime-1', flowType: definition.flowType,
      status: FlowSessionStatus.ACTIVE, chatId: 'group@g.us',
      conversationContext: ChatContext.GROUP, identityId: 'identity:owner@c.us',
      stateJson: state, expiresAt: new Date('2026-07-07T12:00:00.000Z')
    };
    const db: any = {
      flowSession: {
        findUnique: async () => session,
        updateMany: async ({ data }: { data: Record<string, unknown> }) => {
          Object.assign(session, data);
          return { count: 1 };
        }
      },
      flowPrompt: { updateMany: async () => ({ count: 1 }) }
    };
    db.$transaction = async (operation: (transaction: typeof db) => Promise<unknown>) => operation(db);
    const engine = new FlowEngine(transport, db as never, undefined, undefined, 'runtime-1',
      undefined, undefined, new IdentityAddressTestDouble([{
        wid: 'owner@c.us', identityId: 'identity:owner@c.us'
      }]));

    await expect(engine.expireSessionIfDue(session.id, { now: new Date('2026-07-07T12:01:00.000Z') }))
      .resolves.toMatchObject({ status: 'expired' });
    expect(transport.sentMessages).toContainEqual(expect.objectContaining({
      chatId: 'group@g.us',
      payload: expect.objectContaining({
        text: '@owner Flow expired. Start again when ready.',
        options: expect.objectContaining({ mentionedWids: ['owner@c.us'] })
      })
    }));
  });

  it('loses expiry atomically to cancellation without sending an expiry reply', async () => {
    const fixture = createExpiryRaceFixture();
    const transport = new MockTransportAdapter();
    let releaseTranslator!: () => void;
    const translatorGate = new Promise<void>((resolve) => {
      releaseTranslator = resolve;
    });
    const resolveSessionTranslator = vi.fn(async () => {
      await translatorGate;
      return t;
    });
    const engine = new FlowEngine(
      transport,
      fixture.db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      resolveSessionTranslator,
      new IdentityAddressTestDouble()
    );
    engine.register(definition);

    const expiring = engine.expireSessionIfDue(fixture.session.id, {
      now: new Date('2026-07-07T12:31:00.000Z')
    });
    await vi.waitFor(() => expect(resolveSessionTranslator).toHaveBeenCalledOnce());
    await expect(engine.cancelActiveFlow(message('/cancel'))).resolves.toMatchObject({
      status: FlowSessionStatus.CANCELLED
    });
    releaseTranslator();

    await expect(expiring).resolves.toEqual({
      status: 'inactive',
      flowSessionId: fixture.session.id
    });
    expect(fixture.session.status).toBe(FlowSessionStatus.CANCELLED);
    expect(fixture.prompt.status).toBe(FlowPromptStatus.CANCELLED);
    expect(transport.sentMessages).toEqual([]);
  });

  it('defers a stale expiry read after an active flow refreshes state and expiry', async () => {
    const fixture = createExpiryRaceFixture();
    const transport = new MockTransportAdapter();
    const queue = { add: vi.fn(async () => undefined) };
    let releaseTranslator!: () => void;
    const translatorGate = new Promise<void>((resolve) => {
      releaseTranslator = resolve;
    });
    const resolveSessionTranslator = vi.fn(async () => {
      await translatorGate;
      return t;
    });
    const engine = new FlowEngine(
      transport,
      fixture.db as never,
      undefined,
      queue as never,
      'runtime-1',
      undefined,
      resolveSessionTranslator,
      new IdentityAddressTestDouble()
    );
    engine.register(definition);

    const expiring = engine.expireSessionIfDue(fixture.session.id, {
      now: new Date('2026-07-07T12:31:00.000Z')
    });
    await vi.waitFor(() => expect(resolveSessionTranslator).toHaveBeenCalledOnce());
    fixture.session.stateJson = {
      ...fixture.session.stateJson,
      data: { refreshed: true }
    };
    fixture.session.expiresAt = new Date(Date.now() + 10 * 60_000);
    const refreshedExpiry = fixture.session.expiresAt;
    releaseTranslator();

    await expect(expiring).resolves.toEqual({
      status: 'deferred',
      flowSessionId: fixture.session.id,
      expiresAt: refreshedExpiry
    });
    expect(fixture.session.status).toBe(FlowSessionStatus.ACTIVE);
    expect(fixture.prompt.status).toBe(FlowPromptStatus.OPEN);
    expect(transport.sentMessages).toEqual([]);
    expect(queue.add).toHaveBeenCalledWith(
      'flowSession.expire',
      expect.anything(),
      expect.objectContaining({ delay: expect.any(Number) })
    );
  });

  it('reschedules stale expiration jobs when the session timeout was refreshed', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-07T12:05:00.000Z'));
    const transport = new MockTransportAdapter();
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const session = {
      id: 'flow-session-1',
      runtimeBindingId: 'runtime-1',
      flowType: definition.flowType,
      status: FlowSessionStatus.ACTIVE,
      chatId: 'owner@c.us',
      identityId: 'identity:owner@c.us',
      stateJson: state,
      expiresAt: new Date('2026-07-07T12:10:00.000Z')
    };
    const db = {
      flowSession: {
        findUnique: async () => session,
        update: async () => {
          throw new Error('stale expiration job should not update the session');
        }
      }
    };
    const engine = new FlowEngine(
      transport,
      db as never,
      undefined,
      queue as never,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble()
    );

    await expect(engine.expireSessionIfDue('flow-session-1', {
      now: new Date('2026-07-07T12:05:00.000Z')
    })).resolves.toEqual({
      status: 'deferred',
      flowSessionId: 'flow-session-1',
      expiresAt: session.expiresAt
    });

    expect(transport.sentMessages).toEqual([]);
    expect(queue.add).toHaveBeenCalledWith(
      'flowSession.expire',
      { type: 'flowSession.expire', payload: { flowSessionId: 'flow-session-1' } },
      expect.objectContaining({
        delay: 300_000,
        jobId: 'flowSession.expire:flow-session-1:1783426200000'
      })
    );
  });

  it('matches private sessions across actor aliases', async () => {
    const transport = new MockTransportAdapter();
    const session = {
      id: 'flow-session-1',
      flowType: definition.flowType,
      status: FlowSessionStatus.ACTIVE,
      chatId: 'owner@c.us',
      identityId: 'identity:owner@c.us',
      stateJson: state,
      expiresAt: new Date(Date.now() + 10 * 60_000)
    };
    let whereClause: unknown;
    const db = {
      flowSession: {
        findMany: async (args: { where: unknown }) => {
          whereClause = args.where;
          return [session];
        },
        updateMany: async ({ data }: { data: unknown }) => {
          Object.assign(session, data);
          return { count: 1 };
        }
      }
    };
    const engine = new FlowEngine(
      transport,
      db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble([
        { wid: 'owner@lid', aliases: ['owner@lid', 'owner@c.us'], deliveryChatId: 'owner@lid' }
      ])
    );
    engine.register(definition);
    const aliasMessage = message('Sintra', {
      chatId: 'owner@lid',
      senderWid: 'owner@lid'
    });

    await expect(engine.hasActiveFlow(aliasMessage, {
      actor: testMessageActor('owner@lid', ['owner@lid', 'owner@c.us'], {
        deliveryChatId: 'owner@lid'
      })
    })).resolves.toBe(true);
    await engine.handleFlowInput(aliasMessage, 'Sintra', {
      actor: testMessageActor('owner@lid', ['owner@lid', 'owner@c.us'], {
        deliveryChatId: 'owner@lid'
      })
    });

    expect(JSON.stringify(whereClause)).toContain('owner@c.us');
    expect(transport.sentMessages).not.toContainEqual(expect.objectContaining({
      payload: expect.objectContaining({ text: 'Flow expired localized.' })
    }));
  });

  it('uses the provided translator for expired orphaned sessions', async () => {
    const transport = new MockTransportAdapter();
    const session = {
      id: 'flow-session-1',
      runtimeBindingId: 'runtime-1',
      flowType: 'missing.definition',
      status: FlowSessionStatus.ACTIVE,
      chatId: 'owner@lid',
      identityId: 'identity:owner@c.us',
      stateJson: state,
      expiresAt: new Date('2026-07-07T12:00:00.000Z')
    };
    const db: any = {
      flowSession: {
        findMany: async () => [session],
        updateMany: async ({ data }: { data: Record<string, unknown> }) => {
          Object.assign(session, data);
          return { count: 1 };
        }
      },
      flowPrompt: {
        updateMany: async () => ({ count: 1 })
      }
    };
    db.$transaction = async (operation: (transaction: typeof db) => Promise<unknown>) => operation(db);
    const engine = new FlowEngine(
      transport,
      db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble([
        { wid: 'owner@lid', aliases: ['owner@lid', 'owner@c.us'], deliveryChatId: 'owner@lid' }
      ])
    );
    const pt = (key: string) => key === 'core.flow.expired' ? 'Fluxo expirado traduzido.' : key;

    await engine.handleFlowInput(message('Sintra', {
      chatId: 'owner@lid',
      senderWid: 'owner@lid'
    }), 'Sintra', { t: pt });

    expect(transport.sentMessages).toContainEqual(expect.objectContaining({
      chatId: 'owner@lid',
      payload: expect.objectContaining({ text: 'Fluxo expirado traduzido.' })
    }));
  });

  it('moves a private flow session into the fallback group after fallback delivery', async () => {
    class FallbackTransport extends MockTransportAdapter {
      override async sendText(...args: Parameters<MockTransportAdapter['sendText']>): ReturnType<MockTransportAdapter['sendText']> {
        const [chatId, text, options] = args;
        await super.sendText(chatId, text, options);
        if (!chatId.endsWith('@g.us') && options?.privateDeliveryFallback) {
          return Promise.resolve({
            messageId: 'fallback-message-1',
            deliveryChatId: options.privateDeliveryFallback.chatId,
            privateDeliveryFallback: {
              ...options.privateDeliveryFallback,
              reason: 'private refused'
            }
          });
        }
        return Promise.resolve({ messageId: 'message-1' });
      }
    }
    const transport = new FallbackTransport();
    const updates: unknown[] = [];
    const textDefinition: FlowDefinition = {
      flowType: 'test.private-fallback',
      t,
      initialStepId: 'place',
      context: 'either',
      timeoutMinutes: 10,
      steps: {
        place: {
          id: 'place',
          kind: 'text',
          prompt: 'Where?'
        }
      }
    };
    let session: any;
    const db = {
      flowSession: {
        create: async ({ data }: { data: any }) => {
          session = {
            id: 'flow-session-1',
            status: FlowSessionStatus.ACTIVE,
            ...data
          };
          return session;
        },
        findUnique: async ({ where }: { where: { id: string } }) => (
          session?.id === where.id ? session : null
        ),
        update: async (args: { data: any }) => {
          updates.push(args.data);
          Object.assign(session, args.data);
          return session;
        }
      },
      menuOption: {
        deleteMany: async () => ({}),
        createMany: async () => ({ count: 0 })
      }
    };
    const engine = new FlowEngine(
      transport,
      db as never,
      undefined,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble()
    );

    const result = await engine.startFlow({
      definition: textDefinition,
      message: message('/event', {
        chatId: '100000000000001@lid',
        senderWid: '100000000000001@lid'
      }),
      conversationChatId: '100000000000001@lid',
      conversationContext: 'private',
      privateDeliveryFallback: {
        chatId: 'group@g.us',
        mentionedWids: ['351900000001@c.us'],
        quotedMessageId: 'message-1'
      }
    });

    expect(result).toMatchObject({
      flowSessionId: 'flow-session-1',
      privateDeliveryFallback: {
        chatId: 'group@g.us',
        mentionedWids: ['351900000001@c.us'],
        quotedMessageId: 'message-1',
        reason: 'private refused'
      }
    });
    expect(updates).toContainEqual(expect.objectContaining({
      chatId: 'group@g.us',
      conversationChatId: 'group@g.us',
      conversationContext: 'GROUP'
    }));
    expect(transport.sentMessages).toContainEqual(expect.objectContaining({
      chatId: '100000000000001@lid',
      payload: expect.objectContaining({
        options: expect.objectContaining({
          privateDeliveryFallback: {
            chatId: 'group@g.us',
            mentionedWids: ['351900000001@c.us'],
            quotedMessageId: 'message-1'
          }
        })
      })
    }));
  });
});

function message(body: string, overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: 'owner@c.us',
    authorWid: 'owner@c.us',
    senderWid: 'owner@c.us',
    fromMe: false,
    timestamp: new Date('2026-07-07T12:31:00.000Z'),
    type: 'chat',
    body,
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'private',
    ...overrides
  };
}

describe('assistant-owned flow inputs', () => {
  it('requires a current approval and keeps internal prompts off the transport', async () => {
    const fixture = createChoiceFlowEngineFixture();
    const owner = { runId: 'task', operationId: 'step', runtimeBindingId: 'runtime-1', unitId: 'scope-1', actorIdentityId: 'identity:owner@c.us' };
    let approved = false;
    fixture.db.workflowRun = { findFirst: async () => ({ status: approved ? 'running' : 'awaiting_approval', stateJson: {
      principal: { actorIdentityId: owner.actorIdentityId, unitId: owner.unitId },
      proposalDigest: 'proposal', ...(approved ? { approvedDigest: 'proposal' } : {})
    } }) };
    fixture.db.flowPrompt.upsert = async ({ where, create }: any) => await fixture.db.flowPrompt.findUnique({ where }) ?? fixture.db.flowPrompt.create({ data: create });
    fixture.db.flowPrompt.findMany = async () => fixture.flowPrompts.filter((prompt) => prompt.status === 'OPEN');
    fixture.db.flowPrompt.count = async () => fixture.flowPrompts.filter((prompt) => prompt.status === 'LOCKED').length;
    const start = () => fixture.engine.startFlow({ definition, message: message('/choose', {
      chatId: 'group@g.us', authorWid: 'owner@c.us', senderWid: 'owner@c.us', context: 'group'
    }) });
    await expect(fixture.engine.withAssistantWorkflow(owner, start)).rejects.toThrow('not currently approved');
    expect(fixture.session).toBeUndefined();
    approved = true;
    await fixture.engine.withAssistantWorkflow(owner, start);
    expect(fixture.transport.sentMessages).toEqual([]);
    const snapshot = await fixture.engine.inspectAssistantWorkflow(owner);
    expect(snapshot.inputs).toHaveLength(1);
    const prompt = snapshot.inputs[0]!;
    await expect(fixture.engine.answerAssistantWorkflow({ owner, id: prompt.id, type: 'prompt', revision: prompt.revision,
      optionIds: [prompt.options[0]!.id], actor: testMessageActor('intruder@c.us') })).rejects.toThrow('original requester');
    await expect(fixture.engine.answerAssistantWorkflow({ owner, id: prompt.id, type: 'prompt', revision: 'stale',
      optionIds: [prompt.options[0]!.id], actor: testMessageActor('owner@c.us') })).rejects.toThrow('changed');
    const answered = await fixture.engine.answerAssistantWorkflow({ owner, id: prompt.id, type: 'prompt', revision: prompt.revision,
      optionIds: [prompt.options[0]!.id], actor: testMessageActor('owner@c.us') });
    expect(answered.accepted).toBe(true);
    expect(fixture.transport.sentMessages).toEqual([]);
    expect(fixture.session.stateJson.data.menu).toBeDefined();
  });
});

function createExpiryRaceFixture() {
  const session = {
    id: 'flow-session-expiry-race',
    runtimeBindingId: 'runtime-1',
    flowType: definition.flowType,
    status: FlowSessionStatus.ACTIVE as FlowSessionStatus,
    chatId: 'owner@c.us',
    originChatId: 'owner@c.us',
    originContext: 'PRIVATE',
    conversationChatId: 'owner@c.us',
    conversationContext: 'PRIVATE',
    unitId: null,
    identityId: 'identity:owner@c.us',
    stateJson: structuredClone(state),
    expiresAt: new Date('2026-07-07T12:00:00.000Z'),
    createdAt: new Date('2026-07-07T11:00:00.000Z'),
    updatedAt: new Date('2026-07-07T11:00:00.000Z')
  };
  const prompt = {
    flowSessionId: session.id,
    status: FlowPromptStatus.OPEN as FlowPromptStatus
  };
  const db: any = {
    flowSession: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => (
        where.id === session.id ? session : null
      )),
      findMany: vi.fn(async () => (
        session.status === FlowSessionStatus.ACTIVE ? [session] : []
      )),
      updateMany: vi.fn(async ({ where, data }: { where: any; data: Record<string, unknown> }) => {
        if (
          where.id !== session.id
          || (where.runtimeBindingId !== undefined && where.runtimeBindingId !== session.runtimeBindingId)
          || (where.status !== undefined && where.status !== session.status)
          || (where.expiresAt !== undefined && where.expiresAt.getTime() !== session.expiresAt.getTime())
          || (where.stateJson?.equals !== undefined
            && !isDeepStrictEqual(where.stateJson.equals, session.stateJson))
        ) {
          return { count: 0 };
        }
        Object.assign(session, data, { updatedAt: new Date() });
        return { count: 1 };
      })
    },
    flowPrompt: {
      updateMany: vi.fn(async ({ where, data }: { where: any; data: { status: FlowPromptStatus } }) => {
        if (
          where.flowSessionId !== session.id
          || (where.status !== undefined
            && where.status !== prompt.status
            && !where.status?.in?.includes(prompt.status))
        ) {
          return { count: 0 };
        }
        prompt.status = data.status;
        return { count: 1 };
      })
    }
  };
  db.$transaction = async <T>(operation: (transaction: typeof db) => Promise<T>): Promise<T> => {
    const beforeSession = structuredClone(session);
    const beforePrompt = structuredClone(prompt);
    try {
      return await operation(db);
    } catch (error) {
      Object.assign(session, beforeSession);
      Object.assign(prompt, beforePrompt);
      throw error;
    }
  };
  return { db, session, prompt };
}

function createChoiceFlowEngineFixture() {
  const transport = new MockTransportAdapter();
  const flowPrompts: any[] = [];
  const flowPromptMessages: any[] = [];
  const menuOptions: any[] = [];
  let session: any;
  const conversationDb = commandConversationDatabase();
  const db: any = {
    commandConversation: conversationDb.commandConversation,
    flowSession: {
      create: async ({ data }: { data: any }) => {
        session = {
          id: 'flow-session-1',
          status: FlowSessionStatus.ACTIVE,
          ...data
        };
        return session;
      },
      findMany: async () => session ? [session] : [],
      findFirst: async ({ where }: { where: any }) => session && Object.entries(where).every(([key, value]) => session[key] === value) ? session : null,
      findUnique: async ({ where }: { where: { id: string } }) => (
        session?.id === where.id ? session : null
      ),
      update: async ({ data }: { data: any }) => {
        Object.assign(session, data);
        return session;
      },
      updateMany: async ({ where, data }: { where: any; data: any }) => {
        const expectedState = where.stateJson?.equals;
        const matches = session
          && (where.id === undefined || session.id === where.id)
          && (where.runtimeBindingId === undefined || session.runtimeBindingId === where.runtimeBindingId)
          && (where.status === undefined || session.status === where.status)
          && (expectedState === undefined || isDeepStrictEqual(session.stateJson, expectedState));
        if (!matches) {
          return { count: 0 };
        }
        Object.assign(session, data);
        return { count: 1 };
      }
    },
    menuOption: {
      deleteMany: async ({ where }: { where: { flowSessionId: string } }) => {
        const retained = menuOptions.filter((option) => option.flowSessionId !== where.flowSessionId);
        const count = menuOptions.length - retained.length;
        menuOptions.splice(0, menuOptions.length, ...retained);
        return { count };
      },
      createMany: async ({ data }: { data: any[] }) => {
        menuOptions.push(...structuredClone(data));
        return { count: data.length };
      }
    },
    flowPrompt: {
      findUnique: async ({ where, include }: {
        where: { id?: string; deliveryKey?: string };
        include?: { messages?: boolean };
      }) => {
        const row = flowPrompts.find((candidate) => (
          (where.id !== undefined && candidate.id === where.id)
          || (where.deliveryKey !== undefined && candidate.deliveryKey === where.deliveryKey)
        ));
        if (!row) {
          return null;
        }
        return {
          ...row,
          ...(include?.messages
            ? { messages: flowPromptMessages.filter((message) => message.flowPromptId === row.id) }
            : {})
        };
      },
      create: async ({ data }: { data: any }) => {
        const row = {
          id: `flow-prompt-${flowPrompts.length + 1}`,
          status: 'PENDING_DELIVERY',
          createdAt: new Date('2026-07-27T12:00:00.000Z'),
          updatedAt: new Date('2026-07-27T12:00:00.000Z'),
          expiresAt: null,
          lockedByWid: null,
          lockedAt: null,
          lockedOptionIdsJson: null,
          lockedOptionLabelsJson: null,
          deliveryCompletedAt: null,
          deliveryFailedAt: null,
          deliveryLastError: null,
          deliveryLastOutcome: null,
          ...data
        };
        flowPrompts.push(row);
        return { ...row, messages: [] };
      },
      update: async ({ where, data }: { where: { id: string }; data: any }) => {
        const row = flowPrompts.find((candidate) => candidate.id === where.id);
        if (!row) {
          throw new Error(`Unknown flow prompt ${where.id}`);
        }
        Object.assign(row, data, { updatedAt: new Date() });
        return row;
      },
      updateMany: async ({ where, data }: { where: any; data: any }) => {
        const rows = flowPrompts.filter((candidate) => (
          (where.id === undefined || candidate.id === where.id)
          && (where.flowSessionId === undefined || candidate.flowSessionId === where.flowSessionId)
          && (where.stepId === undefined || candidate.stepId === where.stepId)
          && (where.deliveryKey === undefined || candidate.deliveryKey === where.deliveryKey)
          && (where.status === undefined
            || candidate.status === where.status
            || where.status?.in?.includes(candidate.status))
          && (where.deliveryRoute === undefined || candidate.deliveryRoute === where.deliveryRoute)
          && (where.deliveryCompletedAt === undefined
            || (where.deliveryCompletedAt?.not === null && candidate.deliveryCompletedAt !== null)
            || candidate.deliveryCompletedAt === where.deliveryCompletedAt)
        ));
        rows.forEach((row) => Object.assign(row, data, { updatedAt: new Date() }));
        return { count: rows.length };
      }
    },
    flowPromptVote: {
      create: async () => ({}),
      upsert: async () => ({})
    },
    flowPromptMessage: {
      create: async ({ data }: { data: any }) => {
        const row = {
          id: `flow-prompt-message-${flowPromptMessages.length + 1}`,
          createdAt: new Date('2026-07-27T12:00:00.000Z'),
          ...data
        };
        flowPromptMessages.push(row);
        return row;
      },
      findMany: async ({ where, include }: { where: any; include?: { flowPrompt?: boolean } }) => (
        flowPromptMessages.flatMap((candidate) => {
          const prompt = flowPrompts.find((row) => row.id === candidate.flowPromptId);
          const matchesFlowPrompt = where.flowPromptId === undefined
            || candidate.flowPromptId === where.flowPromptId;
          const matchesPart = !where.deliveryPartKey
            || where.deliveryPartKey.in.includes(candidate.deliveryPartKey);
          const matchesChat = !where.chatId?.in || where.chatId.in.includes(candidate.chatId);
          const matchesPromptStatus = !where.flowPrompt?.status
            || prompt?.status === where.flowPrompt.status;
          if (!matchesFlowPrompt || !matchesPart || !matchesChat || !matchesPromptStatus) {
            return [];
          }
          return [{
            ...candidate,
            ...(include?.flowPrompt ? { flowPrompt: prompt } : {})
          }];
        })
      ),
      findUnique: async ({ where, include }: {
        where: { pollWaMsgId?: string; deliveryPartKey?: string };
        include?: { flowPrompt?: boolean };
      }) => {
        const row = flowPromptMessages.find((candidate) => (
          (where.pollWaMsgId !== undefined && candidate.pollWaMsgId === where.pollWaMsgId)
          || (where.deliveryPartKey !== undefined && candidate.deliveryPartKey === where.deliveryPartKey)
        ));
        if (!row) {
          return null;
        }
        return {
          ...row,
          ...(include?.flowPrompt
            ? { flowPrompt: flowPrompts.find((candidate) => candidate.id === row.flowPromptId) }
            : {})
        };
      }
    },
    $transaction: async (operation: (transaction: any) => Promise<unknown>) => {
      const beforeSession = session ? structuredClone(session) : undefined;
      const beforePrompts = structuredClone(flowPrompts);
      const beforeMessages = structuredClone(flowPromptMessages);
      const beforeMenuOptions = structuredClone(menuOptions);
      try {
        return await operation({
          ...db,
          $queryRaw: async (query: { sql?: string }) => query.sql?.includes('CommandConversation')
            ? conversationDb.$queryRaw(query as never) : session
            ? [{ id: session.id, status: session.status, runtimeBindingId: session.runtimeBindingId }]
            : []
        });
      } catch (error) {
        session = beforeSession;
        flowPrompts.splice(0, flowPrompts.length, ...beforePrompts);
        flowPromptMessages.splice(0, flowPromptMessages.length, ...beforeMessages);
        menuOptions.splice(0, menuOptions.length, ...beforeMenuOptions);
        throw error;
      }
    }
  };
  const audit = {
    record: vi.fn(async () => undefined)
  };
  return {
    transport,
    engine: new FlowEngine(
      transport,
      db,
      audit,
      undefined,
      'runtime-1',
      undefined,
      undefined,
      new IdentityAddressTestDouble()
    ),
    get session() {
      return session;
    },
    flowPrompts,
    menuOptions,
    db
  };
}

function mockMessageId(chatId: string, localId: string): string {
  return chatId.endsWith('@g.us')
    ? `true_${chatId}_${localId}_bot@mock`
    : `true_${chatId}_${localId}`;
}

function lastSentText(transport: MockTransportAdapter): string {
  const sent = [...transport.sentMessages].reverse().find((message) => message.kind === 'text');
  return (sent?.payload as { text?: string } | undefined)?.text ?? '';
}
