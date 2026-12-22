import { randomUUID } from 'node:crypto';
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from 'vitest';
import { PrismaClient } from '@prisma/client';
import { FlowEngine } from '../src/adminBot/flows/flowEngine';
import { pluginFlowOwner } from '../src/adminBot/flows/pluginFlowOwner';
import { encodeNativePrompt } from '../src/platform/whatsappControls/nativePrompts';
import {
  inlineAnswers,
  nativeFlowPrompt,
  nativeFlowStanza,
  nativeReplySelection
} from '../src/adminBot/flows/nativeFlowPrompt';
import { FlowPromptManager } from '../src/adminBot/flows/flowPromptManager';
import { parseFlowPromptDeliveryPlan } from '../src/adminBot/flows/flowPromptDeliveryPlan';
import { previewAssistantFlow } from '../packages/plugin-sdk/src/flow-preview';
import {
  flowFormFieldsSchema,
  validateFlowForm,
  type FlowFormField
} from '../packages/plugin-sdk/src/flow-form';
import { resolveFlowFormSubmission, resolveFlowStepInput } from '../packages/plugin-sdk/src/flow-input';
import type { FlowDefinition, FlowState, FlowStep } from '../packages/plugin-sdk/src/flow-types';
import { DEFAULT_NATIVE_CONTROL_POLICY } from '../src/platform/whatsappControls/nativeControlPolicy';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { TransportDeliveryError } from '../src/platform/transport/transportErrors';
import { PrivateMessageHeldError } from '../src/platform/transport/privateMessageSafety';

// Keys stand in for wording, except the confirm button's label: a button label has to fit a button, as the real one does.
const t = (key: string) => key === 'core.flow.native.confirm' ? 'Confirm' : key;
const fields: FlowFormField[] = [
  {
    id: 'one',
    label: 'One',
    choices: [
      { id: 'a', title: 'A' },
      { id: 'b', title: 'B' }
    ],
    required: true,
    multiple: false
  },
  {
    id: 'many',
    label: 'Many',
    choices: [
      { id: 'c', title: 'C' },
      { id: 'd', title: 'D' }
    ],
    required: false,
    multiple: true
  }
];
const form: FlowDefinition = {
  t,
  flowType: 'survey',
  initialStepId: 'survey',
  context: 'private',
  timeoutMinutes: 10,
  steps: {
    survey: { id: 'survey', kind: 'form', prompt: 'Survey', fields, nextStepId: 'confirmation' },
    confirmation: { id: 'confirmation', kind: 'confirmation', prompt: 'Confirm' }
  }
};
function incoming(chat: string, parent: string, selectedId: string): NormalizedMessage {
  return {
    id: 'false_' + chat + '_' + randomUUID(),
    chatId: chat,
    authorWid: chat,
    senderWid: chat,
    fromMe: false,
    context: 'private',
    type: 'chat',
    timestamp: new Date(),
    hasMedia: false,
    links: [],
    mentions: [],
    body: '1',
    replyTo: { messageId: 'true_' + chat + '_' + parent },
    payload: { version: 1, kind: 'interactive_response', response: { controlType: 'template', selectedId } }
  };
}
function typed(chat: string, body: string): NormalizedMessage {
  const { replyTo: _replyTo, payload: _payload, ...message } = incoming(chat, 'unused', '');
  return { ...message, body };
}
const refused = () => new TransportDeliveryError('Invalid prompt destination or content', 'not_sent', 'http_client_rejected');
afterEach(() => vi.unstubAllEnvs());

describe('native flow presentation and shared reducer', () => {
  it.each([
    [1, 'buttons'],
    [3, 'buttons'],
    [4, 'inline-form'],
    [10, 'inline-form'],
    [11, undefined]
  ] as const)('presents %i visible options', (count, kind) => {
    const options = Array.from({ length: count }, (_, i) => ({
      id: i ? 'option-' + i : 'core-flow-control-back',
      number: i + 1,
      label: 'Option ' + i
    }));
    expect(nativeFlowPrompt({ binding: 'lab', options, question: 'Choose', t })?.prompt.kind).toBe(kind);
    expect(nativeFlowPrompt({ binding: 'any-account', options, question: 'Choose', t })?.prompt.kind).toBe(kind);
    expect(nativeFlowPrompt({ options, question: 'Choose', t })).toBeUndefined();
  });
  it('encodes an authored prompt without adding a title or a generic form label', () => {
    const question = 'Qual é o setor?';
    const options = ['Norte', 'Sul', 'Este', 'Oeste'].map((label, index) => ({
      id: label, label, number: index + 1
    }));
    const result = nativeFlowPrompt({ binding: 'lab', authoredPrompt: true, question, options, t });
    const prompt = result?.prompt;
    expect(prompt).toMatchObject({ kind: 'inline-form', body: question, fields: [{ label: question }] });
    expect(prompt).not.toHaveProperty('title');
    if (prompt?.kind !== 'inline-form') throw new Error('Expected the authored form');
    expect(encodeNativePrompt(prompt).content).not.toHaveProperty('header');
    expect(nativeFlowPrompt({ binding: 'lab', question, options, t })?.prompt).toMatchObject({
      kind: 'inline-form', title: 'core.flow.native.choose', fields: [{ label: 'core.flow.native.choose' }]
    });
  });
  it('uses full labels when they fit and numbers every button when one label is too long', () => {
    const choice = (...labels: string[]) => labels.map((label, i) => ({ id: 'option-' + i, number: i + 1, label }));
    const render = (options: ReturnType<typeof choice>) => nativeFlowPrompt({ binding: 'lab', options, question: 'Como devo criar este evento?', t });
    expect(render(choice('Saltar a sondagem já', 'Voltar atrás'))?.prompt).toMatchObject({
      kind: 'buttons', choices: [{ title: 'Saltar a sondagem já' }, { title: 'Voltar atrás' }]
    });
    const numbered = render(choice('Criar uma sondagem primeiro', 'Saltar a sondagem e criar diretamente o grupo', 'Voltar atrás'))!;
    expect(numbered.prompt).toMatchObject({
      kind: 'buttons', choices: [{ title: '1' }, { title: '2' }, { title: '3' }],
      body: 'Como devo criar este evento?\n1. Criar uma sondagem primeiro\n2. Saltar a sondagem e criar diretamente o grupo\n3. Voltar atrás'
    });
    expect(nativeReplySelection(numbered, incoming('123@lid', 'parent', 'w3'))).toEqual({ optionId: 'option-2' });
  });

  it('uses the offered ID on Android template replies and rejects IDs outside the prompt', () => {
    const content = nativeFlowPrompt({
      binding: 'lab',
      options: [{ id: 'domain-value', label: 'Yes', number: 1 }],
      question: 'Pick',
      t
    })!;
    expect(nativeReplySelection(content, incoming('123@lid', 'parent', 'w1'))).toEqual({
      optionId: 'domain-value'
    });
    expect(nativeReplySelection(content, incoming('123@lid', 'parent', 'unknown'))).toBeUndefined();
  });
  it('maps a multiple-choice form to the original values and rejects duplicate or unknown choices', () => {
    const form = nativeFlowPrompt({
      binding: 'lab', multiple: true, deliveryKey: 'menu-1', question: 'Choose', t,
      options: ['first', 'second', 'third'].map((id, index) => ({ id, label: id, number: index + 1 }))
    })!;
    if (form.prompt.kind !== 'inline-form') throw new Error('Expected an inline form');
    const field = form.prompt.fields[0]!;
    expect(field.multiple).toBe(true);
    const reply = (choices: string[]) => ({ ...typed('123@lid', ''), nativeContent: {
      kind: 'form-response' as const, form: 'form_message' as const, answers: { [field.id]: choices }
    } });
    expect(nativeReplySelection(form, reply(['w2', 'w3']))).toEqual({ optionId: 'second', additionalOptionIds: ['third'] });
    expect(nativeReplySelection(form, reply(['w2', 'w2']))).toBeUndefined();
    expect(nativeReplySelection(form, reply(['w9']))).toBeUndefined();
  });
  it('reads wrapped single and multiple choices without bypassing the offered options', () => {
    for (const multiple of [false, true]) {
      const menu = nativeFlowPrompt({
        binding: 'lab', multiple, deliveryKey: 'menu-2', question: 'Choose', t,
        options: ['first', 'second', 'third', 'fourth'].map((id, index) => ({ id, label: id, number: index + 1 }))
      })!;
      if (menu.prompt.kind !== 'inline-form') throw new Error('Expected an inline form');
      const id = menu.prompt.fields[0]!.id;
      const select = (choice: string | string[]) => nativeReplySelection(menu, {
        ...typed('123@lid', ''),
        nativeContent: { kind: 'form-response', form: 'form_message', answers: { response: JSON.stringify({ [id]: choice }) } }
      });
      expect(select(multiple ? ['w2', 'w3'] : 'w2')).toEqual(
        multiple ? { optionId: 'second', additionalOptionIds: ['third'] } : { optionId: 'second' });
      expect(select('w9')).toBeUndefined();
      expect(select(['w1', 'w1'])).toBeUndefined();
    }
  });
  it('rejects malformed or mixed wrappers and preserves real response fields', () => {
    for (const response of ['{', 'null', '[]', '{}', '{"other":"a"}', '{"one":[1]}', '{"one":{}}', '{"__proto__":"a"}'])
      expect(inlineAnswers({ response }, fields)).toBeUndefined();
    const direct = { response: '{"one":"a"}' };
    expect(inlineAnswers(direct, [{ id: 'response' }])).toBe(direct);
    expect(inlineAnswers({ ...direct, one: 'b' }, fields)).toBeUndefined();
  });
  it('records the same complete form for native, conversational and preview branches', () => {
    const draft: FlowState = {
      currentStepId: 'survey',
      history: [],
      data: {},
      navigationStack: [],
      formDraft: { stepId: 'survey', mode: 'text', fields, cursor: 0, answers: {} }
    };
    const first = resolveFlowStepInput(form, draft, '2');
    expect(first.state.formDraft?.answers).toEqual({ one: 'b' });
    const back = resolveFlowStepInput(form, structuredClone(first.state), '/back');
    expect(back.state.formDraft?.cursor).toBe(0);
    const final = resolveFlowStepInput(form, JSON.parse(JSON.stringify(first.state)), '1,2');
    const native = resolveFlowFormSubmission(
      form,
      { ...draft, formDraft: { ...draft.formDraft!, mode: 'native' } },
      form.steps.survey!,
      { one: 'b', many: ['c', 'd'] }
    );
    expect(final.state).toEqual(native.state);
    expect(final.state.navigationStack).toHaveLength(1);
    expect(final.state.data.survey).toEqual({ one: 'b', many: ['c', 'd'] });
    expect(resolveFlowStepInput(form, first.state, '/skip').state.data.survey).toEqual({ one: 'b' });
    expect(previewAssistantFlow(form, { 'survey.one': '2', 'survey.many': '1,2' }).current?.field).toBe(
      'confirmation'
    );
    expect(resolveFlowStepInput(form, final.state, '1').status).toBe('error');
    expect(resolveFlowStepInput(form, final.state, 'CONFIRM').status).toBe('complete');
  });
  it('keeps a form WhatsApp sent with fields empty, restricted to this form\'s fields, for the engine to check', () => {
    const content = nativeFlowPrompt({ binding: 'lab', spec: { kind: 'form', fields }, options: [{ id: 'submit', number: 1, label: 'Submit' }], question: 'Survey', t })!;
    const submitted = (answers: unknown) => ({
      ...incoming('123@lid', 'parent', ''), payload: undefined,
      nativeContent: { kind: 'form-response', form: 'form_message', parentId: 'parent', answers }
    }) as unknown as NormalizedMessage;
    expect(nativeReplySelection(content, submitted(JSON.parse('{"many":["c"],"other":"x","__proto__":"y"}')))).toEqual({
      optionId: 'submit', answers: { many: ['c'] }
    });
    expect(nativeReplySelection(content, submitted({ one: 'z', many: [1] }))).toEqual({ optionId: 'submit', answers: { one: 'z' } });
    expect(nativeReplySelection(content, submitted('nope'))).toBeUndefined();
    // Android won't submit a blank field: the optional field offers Skip, which reads back as left out.
    const shown = content.prompt.kind === 'inline-form' ? content.prompt.fields : [];
    expect(shown.map((field) => field.choices.map((choice) => choice.id))).toEqual([['a', 'b'], ['c', 'd', 'skip-question']]);
    expect(shown[1]!.choices.at(-1)!.title).toBe(t('core.flow.skipChoice'));
    expect(content.fields).toEqual(fields);
    expect(nativeReplySelection(content, submitted({ one: 'a', many: ['skip-question'] }))).toEqual({ optionId: 'submit', answers: { one: 'a' } });
    expect(nativeReplySelection(content, submitted({ one: 'a', many: ['c', 'skip-question'] }))).toEqual({
      optionId: 'submit', answers: { one: 'a', many: ['c', 'skip-question'] }
    });
    // A field with no room for Skip is asked as text.
    const crowded = [{ ...fields[1]!, choices: Array.from({ length: 10 }, (_, i) => ({ id: 'x' + i, title: 'X' + i })) }];
    expect(nativeFlowPrompt({ binding: 'lab', spec: { kind: 'form', fields: crowded }, options: [], question: 'Survey', t })).toBeUndefined();
  });
  it('rejects unknown fields, missing answers, duplicate selections and dangerous field IDs', () => {
    for (const answers of [
      {},
      { one: ['a'] },
      { one: 'z' },
      { one: 'a', many: 'c' },
      { one: 'a', many: ['c', 'c'] },
      { one: 'a', other: 'c' }
    ])
      expect(validateFlowForm(fields, answers)).toBeUndefined();
    expect(flowFormFieldsSchema.safeParse([fields[0], fields[0]]).success).toBe(false);
    expect(flowFormFieldsSchema.safeParse([{ ...fields[0], id: 'constructor' }]).success).toBe(false);
  });
  it('reads legacy delivery plans', () => {
    expect(
      parseFlowPromptDeliveryPlan({
        version: 1,
        presentationDecisions: [],
        maxOptionsPerPoll: 12,
        scheduleReconciliation: false,
        primaryParts: [
          {
            key: 'a',
            chatId: 'peer',
            idempotencyKey: 'original',
            messageKind: 'text',
            text: 'Question',
            options: { requiredRemoteChatId: 'peer' }
          }
        ]
      })?.version
    ).toBe(1);
  });
});

const url = process.env.WABP_NATIVE_TEST_DATABASE_URL;
describe.skipIf(!url)('durable native flow routing in PostgreSQL', () => {
  let db: PrismaClient, engine: FlowEngine, manager: FlowPromptManager;
  const binding = 'flow-test-' + randomUUID(),
    peer = '12025550144@c.us',
    wrong = '12025550145@c.us';
  const actor = binding + '-actor',
    other = binding + '-other',
    asker = binding + '-asker',
    askerWid = '12025550146@c.us';
  const transport = Object.assign(new MockTransportAdapter(), { sendNativePrompt: vi.fn() });
  beforeAll(async () => {
    db = new PrismaClient({ datasourceUrl: url! });
    await db.whatsAppAccount.create({ data: { id: binding, displayName: 'Test' } });
    await db.whatsAppSession.create({
      data: { id: binding, whatsAppAccountId: binding, localAuthPath: binding }
    });
    await db.runtimeBinding.create({
      data: { id: binding, whatsAppAccountId: binding, whatsAppSessionId: binding }
    });
    for (const [id, wid] of [
      [actor, peer],
      [other, wrong],
      [asker, askerWid]
    ] as const)
      await db.waIdentity.create({ data: { id, wid, aliases: { create: [{ wid, source: 'test' }] } } });
    manager = new FlowPromptManager(db, undefined, undefined, t, binding);
    engine = new FlowEngine(transport, db, undefined, undefined, binding, t);
  });
  afterAll(async () => {
    if (!db) return;
    await db.flowPrompt.deleteMany({ where: { OR: [{ nativeBindingId: binding }, { purpose: binding }] } });
    await db.jobRecord.deleteMany({
      where: { type: 'whatsapp.native.intent.v1', payloadJson: { path: ['binding'], equals: binding } }
    });
    await db.commandConversation.deleteMany({ where: { runtimeBindingId: binding } });
    await db.whatsAppAccount.delete({ where: { id: binding } });
    await db.waIdentity.deleteMany({ where: { id: { in: [actor, other, asker] } } });
    await db.$disconnect();
  });
  it('saves an early reply, preserves original values after menu reordering and consumes a replay only once', async () => {
    let response: NormalizedMessage;
    const def: FlowDefinition = {
      flowType: binding,
      t,
      initialStepId: 'choice',
      context: 'private',
      timeoutMinutes: 10,
      completionReply: false,
      steps: {
        choice: {
          id: 'choice',
          kind: 'choice',
          prompt: 'Pick',
          options: [
            { label: 'A', value: 'original' },
            { label: 'B', value: 'different' }
          ],
          nextStepId: 'typed'
        },
        typed: { id: 'typed', kind: 'confirmation', prompt: 'Confirm' }
      }
    };
    // The confirmation that follows is a native tap now: every later send gets a receipt.
    transport.sendNativePrompt.mockReset().mockImplementation(async (chat, _prompt, key) => ({
      messageId: 'true_' + chat + '_' + nativeFlowStanza(key)
    }));
    transport.sendNativePrompt.mockImplementationOnce(async (chat, _prompt, key) => {
      response = incoming(chat, nativeFlowStanza(key), 'w1');
      expect(
        (await manager.observeNativeReply({ ...response, isHistoryMessage: true }, transport)).handled
      ).toBe(true);
      expect((await manager.observeNativeReply({ ...response, senderWid: wrong }, transport)).handled).toBe(
        false
      );
      expect((await manager.observeNativeReply(incoming(chat, 'otherparent', 'w1'), transport)).handled).toBe(
        false
      );
      await manager.observeNativeReply(incoming(chat, nativeFlowStanza(key), 'not-offered'), transport);
      await manager.observeNativeReply(response, transport);
      return { messageId: 'true_' + chat + '_' + nativeFlowStanza(key) };
    });
    const first = await engine.startFlow({ definition: def, message: incoming(peer, 'unused', '') });
    const p = await db.flowPrompt.findFirstOrThrow({
      where: { flowSessionId: first.flowSessionId, stepId: 'choice' }
    });
    expect(p.status).toBe('LOCKED');
    def.steps.choice!.options!.reverse();
    const restarted = new FlowEngine(transport, db, undefined, undefined, binding, t);
    restarted.register(def);
    const lock = await manager.getLockedPromptLock(p.id);
    expect(lock?.selectedOptions[0]?.flowValue).toBe('original');
    expect(await restarted.dispatchPromptLock(lock!, transport)).toBe(true);
    expect(
      (await db.flowSession.findUniqueOrThrow({ where: { id: first.flowSessionId } })).stateJson
    ).toMatchObject({ data: { choice: ['original'] }, currentStepId: 'typed' });
    expect(await manager.observeNativeReply(response!, transport)).toMatchObject({
      handled: true,
      locked: false
    });
    // Revisiting the same field creates a fresh delivery and invalidates the first parent.
    transport.sendNativePrompt.mockImplementation(async (chat, _prompt, key) => ({
      messageId: 'true_' + chat + '_' + nativeFlowStanza(key)
    }));
    await restarted.handleFlowInput(incoming(peer, 'unused', ''), '/back');
    const revisited = await db.flowPrompt.findMany({
      where: { flowSessionId: first.flowSessionId, stepId: 'choice' },
      orderBy: { createdAt: 'asc' }
    });
    expect(revisited).toHaveLength(2);
    expect(revisited[1]!.nativeStanzaId).not.toBe(revisited[0]!.nativeStanzaId);
    expect(await manager.observeNativeReply(response!, transport)).toMatchObject({
      handled: true,
      locked: false
    });
    expect((await db.flowPrompt.findUniqueOrThrow({ where: { id: revisited[1]!.id } })).status).toBe('OPEN');
  });
  it('holds a lost send receipt until its exact parent can be reconciled, without sending a second control', async () => {
    const input = {
      purpose: binding,
      question: 'Question',
      options: [{ id: 'one', label: 'One' }],
      recipientWids: [peer],
      eligibleVoterIdentityIds: [actor],
      questionSendOptions: { idempotencyKey: randomUUID() },
      announceLock: false
    };
    transport.sendNativePrompt.mockReset().mockRejectedValueOnce(new Error('Connection interrupted'));
    await expect(manager.prompt(input, transport)).rejects.toThrow();
    await expect(manager.prompt(input, transport)).rejects.toThrow(/evidence/);
    const parent = await db.flowPrompt.findFirstOrThrow({
      where: { deliveryKey: input.questionSendOptions.idempotencyKey }
    });
    await manager.observeNativeReply(incoming(peer, parent.nativeStanzaId!, 'w1'), transport);
    await manager.prompt(input, transport);
    expect(transport.sendNativePrompt).toHaveBeenCalledTimes(1);
    expect((await db.flowPrompt.findUniqueOrThrow({ where: { id: parent.id } })).status).toBe('LOCKED');
  });
  it('sends a held native control once pacing admits it, under the same reserved parent', async () => {
    const input = {
      purpose: binding,
      question: 'Held',
      options: [{ id: 'one', label: 'One' }, { id: 'two', label: 'Two' }],
      recipientWids: [peer],
      eligibleVoterIdentityIds: [actor],
      questionSendOptions: { idempotencyKey: randomUUID() },
      announceLock: false
    };
    transport.sendNativePrompt.mockReset()
      .mockRejectedValueOnce(new PrivateMessageHeldError({ retryAt: new Date(Date.now() + 60_000), reason: 'spacing', audience: 'contact' }))
      .mockImplementation(async (chat, _prompt, key) => ({ messageId: 'true_' + chat + '_' + nativeFlowStanza(key) }));
    await expect(manager.prompt(input, transport)).rejects.toThrow(/held/);
    await manager.prompt(input, transport);
    expect(transport.sendNativePrompt).toHaveBeenCalledTimes(2);
    expect(transport.sendNativePrompt.mock.calls[1]![2]).toBe(transport.sendNativePrompt.mock.calls[0]![2]);
    const prompt = await db.flowPrompt.findFirstOrThrow({ where: { deliveryKey: input.questionSendOptions.idempotencyKey } });
    expect(prompt.status).toBe('OPEN');
    // The parent stays reserved, so the recipient's reply still finds this prompt.
    expect(await manager.observeNativeReply(incoming(peer, prompt.nativeStanzaId!, 'w2'), transport)).toMatchObject({ handled: true, locked: true });
  });
  it('takes typed text as the answer to a form that offers it, never the form\'s own echo or the request that asked it', async () => {
    transport.sendNativePrompt.mockReset()
      .mockImplementation(async (chat, _prompt, key) => ({ messageId: 'true_' + chat + '_' + nativeFlowStanza(key) }));
    // When the platform received the request that made the assistant ask.
    const received = new Date(Date.now() - 1_000);
    const input = {
      purpose: binding + '.assistant-question',
      question: 'Two quick questions first:',
      nativeSpec: { kind: 'form' as const, fields: [
        { id: 'q1', label: 'Which day?', required: false as const, multiple: false as const,
          choices: [{ id: 'q1o1', title: 'Saturday' }, { id: 'q1o2', title: 'Sunday' }] },
        { id: 'q2', label: 'Which crag?', required: false as const, multiple: false as const,
          choices: [{ id: 'q2o1', title: 'Sintra' }, { id: 'q2o2', title: 'Cascais' }] }
      ] },
      options: [{ id: 'submit', label: 'Submit' }],
      freeTextOption: { id: 'answer' },
      recipientWids: [askerWid],
      eligibleVoterIdentityIds: [asker],
      questionSendOptions: { idempotencyKey: randomUUID() },
      announceLock: false
    };
    await manager.prompt(input, transport);
    expect(transport.sendNativePrompt.mock.calls[0]![1]).toMatchObject({ kind: 'inline-form' });
    const prompt = await db.flowPrompt.findFirstOrThrow({ where: { deliveryKey: input.questionSendOptions.idempotencyKey } });
    const sentBefore = transport.sentMessages.length;
    const observe = (message: NormalizedMessage, extra: { promptsCreatedBefore?: Date } = {}) => manager.observePlainReply({
      chatId: askerWid, voterWid: askerWid, body: message.body, incoming: message, fromMe: message.fromMe, transport, ...extra });

    // WhatsApp echoes the form to the bot's own devices; in a private chat the echo reads as the other person's.
    const echo = { ...typed(askerWid, input.question), id: 'true_' + askerWid + '_' + prompt.nativeStanzaId, fromMe: true };
    expect(await observe(echo)).toMatchObject({ handled: true, locked: false, reason: 'ineligible_voter' });
    // The request is matched again after the assistant ran: the form it caused is not what it answers.
    expect(await observe(typed(askerWid, 'Plan the club day'), { promptsCreatedBefore: received })).toEqual({ handled: false });
    expect(transport.sentMessages.length).toBe(sentBefore);
    expect(await db.flowPrompt.findUniqueOrThrow({ where: { id: prompt.id } })).toMatchObject({ status: 'OPEN' });

    // Typed text the form offers to take ("or type your own answer") is the answer.
    expect(await observe(typed(askerWid, 'Sunday at Sintra'))).toMatchObject({ handled: true, locked: true,
      lock: { selectedOptions: [{ id: 'answer', label: 'Sunday at Sintra', isFreeText: true }] } });
  });
  it('sends a refused native choice as the poll it would otherwise be, and never offers the refused control again', async () => {
    const input = {
      purpose: binding,
      question: 'Refused',
      options: [{ id: 'one', label: 'One' }, { id: 'two', label: 'Two' }],
      recipientWids: [peer],
      eligibleVoterIdentityIds: [actor],
      questionSendOptions: { idempotencyKey: randomUUID() },
      announceLock: false
    };
    const before = transport.sentMessages.length;
    transport.sendNativePrompt.mockReset().mockRejectedValue(refused());
    await manager.prompt(input, transport);
    await manager.prompt(input, transport);
    expect(transport.sendNativePrompt).toHaveBeenCalledTimes(1);
    expect(transport.sentMessages.slice(before).map((message) => message.kind)).toEqual(['poll']);
    const prompt = await db.flowPrompt.findFirstOrThrow({ where: { deliveryKey: input.questionSendOptions.idempotencyKey } });
    expect(prompt).toMatchObject({ status: 'OPEN', nativeBindingId: null, nativeStanzaId: null });
    expect(parseFlowPromptDeliveryPlan(prompt.deliveryPlanJson)?.presentationDecisions[0]).toMatchObject({ mode: 'poll', reason: 'native_content_limits' });
  });
  it('keeps long labels in the prompt and locks the original option when a numbered button is tapped', async () => {
    const input = {
      purpose: binding,
      question: 'Como devo criar este evento?',
      options: [{ id: 'poll', label: 'Criar uma sondagem primeiro' }, { id: 'direct', label: 'Saltar a sondagem e criar diretamente o grupo' }],
      recipientWids: [peer],
      eligibleVoterIdentityIds: [actor],
      questionSendOptions: { idempotencyKey: randomUUID() },
      announceLock: false
    };
    const before = transport.sentMessages.length;
    transport.sendNativePrompt.mockReset().mockImplementation(async (chat, _prompt, key) => ({
      messageId: 'true_' + chat + '_' + nativeFlowStanza(key)
    }));
    await manager.prompt(input, transport);
    expect(transport.sendNativePrompt).toHaveBeenCalledOnce();
    expect(transport.sentMessages.slice(before)).toEqual([]);
    const prompt = await db.flowPrompt.findFirstOrThrow({ where: { deliveryKey: input.questionSendOptions.idempotencyKey } });
    const plan = parseFlowPromptDeliveryPlan(prompt.deliveryPlanJson);
    expect(plan?.presentationDecisions[0]).toMatchObject({ mode: 'buttons', reason: 'qualified_native' });
    expect(plan?.primaryParts[0]).toMatchObject({ content: { prompt: {
      choices: [{ id: 'w1', title: '1' }, { id: 'w2', title: '2' }],
      body: 'Como devo criar este evento?\n1. Criar uma sondagem primeiro\n2. Saltar a sondagem e criar diretamente o grupo'
    } } });
    expect(await manager.observeNativeReply(incoming(peer, prompt.nativeStanzaId!, 'w2'), transport)).toMatchObject({
      handled: true, locked: true, lock: { selectedOptions: [{ id: 'direct' }] }
    });
  });
  it('continues a refused native form as typed questions, and /back still leaves the typed form', async () => {
    const def: FlowDefinition = {
      ...form,
      flowType: binding + '-form',
      initialStepId: 'name',
      steps: { name: { id: 'name', kind: 'text', prompt: 'Name', nextStepId: 'survey' }, ...form.steps }
    };
    engine.register(def);
    transport.sendNativePrompt.mockReset().mockRejectedValue(refused());
    await db.flowSession.deleteMany({ where: { runtimeBindingId: binding } });
    const { flowSessionId } = await engine.startFlow({ definition: def, message: typed(peer, 'start') });
    await engine.handleFlowInput(typed(peer, 'Ada'), 'Ada').catch(() => undefined);
    expect(await engine.ensureSessionStepPromptDelivered(flowSessionId)).toBe(true);
    expect(transport.sendNativePrompt).toHaveBeenCalledTimes(1);
    const session = async () => (await db.flowSession.findUniqueOrThrow({ where: { id: flowSessionId } })).stateJson as unknown as FlowState;
    expect(await session()).toMatchObject({ currentStepId: 'survey', formDraft: { mode: 'text', cursor: 0 } });
    expect(await db.flowPrompt.findFirstOrThrow({ where: { flowSessionId, stepId: 'survey' } })).toMatchObject({ status: 'CANCELLED' });
    expect(transport.sentMessages.at(-1)).toMatchObject({ kind: 'text', payload: { text: expect.stringContaining('1. A') } });
    await engine.handleFlowInput(typed(peer, '1'), '1');
    expect(await session()).toMatchObject({ currentStepId: 'survey', formDraft: { mode: 'text', cursor: 1, answers: { one: 'a' } } });
    await engine.handleFlowInput(typed(peer, '/back'), '/back');
    await engine.handleFlowInput(typed(peer, '/back'), '/back');
    expect(await session()).toMatchObject({ currentStepId: 'name' });
  });
  it('keeps an inline choice form open after unrelated text and still accepts a typed choice', async () => {
    const def: FlowDefinition = {
      t, flowType: binding + '-typed-menu', initialStepId: 'pick', context: 'private', timeoutMinutes: 10,
      steps: {
        pick: { id: 'pick', kind: 'choice', prompt: 'Pick', nextStepId: 'next',
          options: ['a', 'b', 'c', 'd'].map(value => ({ label: value.toUpperCase(), value })) },
        // Its wording depends on the pick, so only the first question goes in the form.
        next: { id: 'next', kind: 'choice', prompt: 'Next', nextStepId: 'done',
          promptForState: state => `Next after ${String(state.data.pick)}`,
          options: [{ label: 'E', value: 'e' }, { label: 'F', value: 'f' }] },
        done: { id: 'done', kind: 'text', prompt: 'Done' }
      }
    };
    engine.register(def);
    const sent: Array<{ kind: string; parent: string }> = [];
    transport.sendNativePrompt.mockReset().mockImplementation(async (chat, prompt, key) => {
      const parent = nativeFlowStanza(key);
      sent.push({ kind: prompt.kind, parent });
      return { messageId: 'true_' + chat + '_' + parent };
    });
    await db.flowSession.deleteMany({ where: { runtimeBindingId: binding } });
    const { flowSessionId } = await engine.startFlow({ definition: def, message: typed(peer, 'start') });
    expect(sent.map(({ kind }) => kind)).toEqual(['inline-form']);
    const prompt = await db.flowPrompt.findFirstOrThrow({ where: { flowSessionId, stepId: 'pick' } });
    const session = async () => (await db.flowSession.findUniqueOrThrow({ where: { id: flowSessionId } })).stateJson as unknown as FlowState;

    // Unrelated conversation should leave the choice form open.
    const before = transport.sentMessages.length;
    await engine.handleFlowInput(typed(peer, 'Ya'), 'Ya');
    const replies = transport.sentMessages.slice(before);
    expect(replies).toEqual([expect.objectContaining({ kind: 'text', payload: expect.objectContaining({ text: expect.stringContaining('core.flow.choice.unrecognized') }) })]);
    expect(JSON.stringify(replies)).not.toMatch(/\*1\*\) A/);
    expect(await db.flowPrompt.findUniqueOrThrow({ where: { id: prompt.id } })).toMatchObject({ status: 'OPEN' });
    expect((await session()).data.__coreTypedOnly).toBeUndefined();

    // A typed answer still counts, and the next question is native again.
    await engine.handleFlowInput(typed(peer, '2'), '2');
    expect(await session()).toMatchObject({ currentStepId: 'next', data: { pick: ['b'] } });
    expect(sent.map(({ kind }) => kind)).toEqual(['inline-form', 'buttons']);
    // Back is the first button, so F is the third.
    const tap = await manager.observeNativeReply(incoming(peer, sent[1]!.parent, 'w3'), transport);
    expect(tap).toMatchObject({ handled: true, locked: true });
    if (tap.handled && tap.locked) expect(await engine.dispatchPromptLock(tap.lock, transport)).toBe(true);
    expect(await session()).toMatchObject({ currentStepId: 'done', data: { next: ['f'] } });
  });
  it('keeps a native form and a tap confirmation open when the person types something else, pointing to them', async () => {
    const def: FlowDefinition = {
      ...form, flowType: binding + '-typed-form',
      steps: { ...form.steps, confirmation: { id: 'confirmation', kind: 'confirmation', prompt: 'Confirm', confirmationMode: 'tap' } }
    };
    engine.register(def);
    const sent: Array<{ kind: string; parent: string }> = [];
    transport.sendNativePrompt.mockReset().mockImplementation(async (chat, prompt, key) => {
      const parent = nativeFlowStanza(key);
      sent.push({ kind: prompt.kind, parent });
      return { messageId: 'true_' + chat + '_' + parent };
    });
    await db.flowSession.deleteMany({ where: { runtimeBindingId: binding } });
    const { flowSessionId } = await engine.startFlow({ definition: def, message: typed(peer, 'start') });
    expect(sent.map(({ kind }) => kind)).toEqual(['inline-form']);
    const session = async () => (await db.flowSession.findUniqueOrThrow({ where: { id: flowSessionId } })).stateJson as unknown as FlowState;
    const first = (await session()).promptDelivery!.deliveryKey;

    const beforeFormText = transport.sentMessages.length;
    await engine.handleFlowInput(typed(peer, 'A please'), 'A please');
    expect(transport.sentMessages.slice(beforeFormText)).toEqual([]);
    expect(await db.flowPrompt.findFirstOrThrow({ where: { flowSessionId, stepId: 'survey' } })).toMatchObject({ status: 'OPEN' });
    const state = await session();
    expect(state).toMatchObject({ currentStepId: 'survey', formDraft: { mode: 'native' }, promptDelivery: { deliveryKey: first } });
    expect(state.data.__coreTypedOnly).toBeUndefined();

    // The form still takes its answers, and the confirmation that follows is still a tap.
    const submission = {
      ...incoming(peer, sent[0]!.parent, ''), payload: undefined,
      nativeContent: { kind: 'form-response', form: 'form_message', parentId: sent[0]!.parent, answers: { one: 'b', many: ['c'] } }
    } as unknown as NormalizedMessage;
    const observed = await manager.observeNativeReply(submission, transport);
    expect(observed).toMatchObject({ handled: true, locked: true });
    if (observed.handled && observed.locked) expect(await engine.dispatchPromptLock(observed.lock, transport)).toBe(true);
    expect(await session()).toMatchObject({ currentStepId: 'confirmation', promptDelivery: { confirmationMode: 'tap' } });
    expect(sent.map(({ kind }) => kind)).toEqual(['inline-form', 'buttons']);

    const beforeConfirmationText = transport.sentMessages.length;
    await engine.handleFlowInput(typed(peer, 'ok'), 'ok');
    expect(transport.sentMessages.slice(beforeConfirmationText)).toEqual([]);
    expect(await session()).toMatchObject({ currentStepId: 'confirmation', promptDelivery: { confirmationMode: 'tap' } });
    await engine.handleFlowInput(typed(peer, 'CONFIRM'), 'CONFIRM');
    expect(await db.flowSession.findUniqueOrThrow({ where: { id: flowSessionId } })).toMatchObject({ status: 'COMPLETED' });
  });
  it('continues a native form submitted with a required field empty as typed questions, keeping the other answers', async () => {
    const def: FlowDefinition = { ...form, flowType: binding + '-partial' };
    engine.register(def);
    let parent = '';
    transport.sendNativePrompt.mockReset().mockImplementation(async (chat, _prompt, key) => {
      parent = nativeFlowStanza(key);
      return { messageId: 'true_' + chat + '_' + parent };
    });
    await db.flowSession.deleteMany({ where: { runtimeBindingId: binding } });
    const { flowSessionId } = await engine.startFlow({ definition: def, message: typed(peer, 'start') });
    const submission = {
      ...incoming(peer, parent, ''), payload: undefined,
      nativeContent: { kind: 'form-response', form: 'form_message', parentId: parent, answers: { one: '', many: ['d'] } }
    } as unknown as NormalizedMessage;
    const observed = await manager.observeNativeReply(submission, transport);
    expect(observed).toMatchObject({ handled: true, locked: true });
    if (observed.handled && observed.locked) expect(await engine.dispatchPromptLock(observed.lock, transport)).toBe(true);
    const state = (await db.flowSession.findUniqueOrThrow({ where: { id: flowSessionId } })).stateJson as unknown as FlowState;
    expect(state).toMatchObject({ currentStepId: 'survey', formDraft: { mode: 'text', cursor: 0, answers: { many: ['d'] } } });
    expect(transport.sentMessages.at(-1)).toMatchObject({ kind: 'text', payload: { text: expect.stringContaining('1. A') } });
    await engine.handleFlowInput(typed(peer, '2'), '2');
    await engine.handleFlowInput(typed(peer, '1'), '1');
    expect((await db.flowSession.findUniqueOrThrow({ where: { id: flowSessionId } })).stateJson)
      .toMatchObject({ currentStepId: 'confirmation', data: { survey: { one: 'b', many: ['c'] } } });
  });
  const pick = (id: string, values: string[], nextStepId: string, extra: Partial<FlowStep> = {}): FlowStep => ({
    id, kind: 'choice', prompt: id + '?', nextStepId, options: values.map((value) => ({ label: value.toUpperCase(), value })), ...extra
  });
  const formReply = (parent: string, answers: Record<string, string | string[]>) => ({
    ...incoming(peer, parent, ''), payload: undefined,
    nativeContent: { kind: 'form-response', form: 'form_message', parentId: parent, answers }
  }) as unknown as NormalizedMessage;
  async function startCapturing(def: FlowDefinition, pluginId?: string) {
    const sent: Array<{ prompt: import('../src/platform/whatsappControls/nativePrompts').NativePrompt; parent: string }> = [];
    transport.sendNativePrompt.mockReset().mockImplementation(async (chat, prompt, key) => {
      const parent = nativeFlowStanza(key);
      sent.push({ prompt, parent });
      return { messageId: 'true_' + chat + '_' + parent };
    });
    await db.flowSession.deleteMany({ where: { runtimeBindingId: binding } });
    const start = () => engine.startFlow({ definition: def, message: typed(peer, 'start') });
    const { flowSessionId } = await (pluginId ? pluginFlowOwner.run(pluginId, start) : start());
    const state = async () => (await db.flowSession.findUniqueOrThrow({ where: { id: flowSessionId } })).stateJson as unknown as FlowState;
    const answer = async (message: NormalizedMessage) => {
      const observed = await manager.observeNativeReply(message, transport);
      expect(observed).toMatchObject({ handled: true, locked: true });
      if (observed.handled && observed.locked) expect(await engine.dispatchPromptLock(observed.lock, transport)).toBe(true);
    };
    return { flowSessionId, sent, state, answer };
  }
  it('offers Back on a text step and leaves a typed numeric answer to that step', async () => {
    const run = await startCapturing({
      t, flowType: binding + '-text-back', initialStepId: 'pick', context: 'private', timeoutMinutes: 10,
      steps: {
        pick: pick('pick', ['a', 'b'], 'answer'),
        answer: { id: 'answer', kind: 'text', prompt: 'Type a reference', nextStepId: 'done' },
        done: { id: 'done', kind: 'text', prompt: 'Done' }
      }
    });
    await run.answer(incoming(peer, run.sent[0]!.parent, 'w1'));
    expect(run.sent[1]!.prompt).toMatchObject({ kind: 'buttons', choices: [{ id: 'w1', title: 'core.flow.backChoice' }] });
    await run.answer(incoming(peer, run.sent[1]!.parent, 'w1'));
    expect(await run.state()).toMatchObject({ currentStepId: 'pick' });
    await run.answer(incoming(peer, run.sent[2]!.parent, 'w2'));
    await engine.handleFlowInput(typed(peer, '1'), '1');
    expect(await run.state()).toMatchObject({ currentStepId: 'done', data: { pick: ['b'], answer: '1' } });
  });
  it('offers Skip with Back as buttons on an optional text step, and leaves every typed reply, symbols too, to the step', async () => {
    const def: FlowDefinition = {
      t, flowType: binding + '-text-skip', initialStepId: 'pick', context: 'private', timeoutMinutes: 10,
      steps: {
        pick: pick('pick', ['a', 'b'], 'note'),
        note: { id: 'note', kind: 'text', prompt: 'Any note?', nextStepId: 'done', navigation: { skip: 'option' },
          resolveSkippedInput: () => ({ status: 'use-value', value: null }) },
        done: { id: 'done', kind: 'text', prompt: 'Done' }
      }
    };
    const run = await startCapturing(def);
    await run.answer(incoming(peer, run.sent[0]!.parent, 'w1'));
    // The prompt is the plugin's text; Skip and Back are the buttons under it.
    expect(run.sent[1]!.prompt).toMatchObject({ kind: 'buttons', body: 'Any note?',
      choices: [{ id: 'w1', title: 'core.flow.skipChoice' }, { id: 'w2', title: 'core.flow.backChoice' }] });
    await run.answer(incoming(peer, run.sent[1]!.parent, 'w1'));
    expect(await run.state()).toMatchObject({ currentStepId: 'done', data: { pick: ['a'], note: null } });

    const typedRun = await startCapturing({ ...def, flowType: binding + '-text-skip-typed' });
    await typedRun.answer(incoming(peer, typedRun.sent[0]!.parent, 'w2'));
    // A symbol alone is the step's answer, and so is a number: neither picks a control. (An earlier test's open poll for
    // the same person is closed first: it would claim these as invalid picks.)
    await db.flowPrompt.updateMany({ where: { status: 'OPEN', purpose: binding }, data: { status: 'CANCELLED' } });
    for (const body of ['+', '1']) expect(await manager.observePlainReply({ chatId: peer, voterWid: peer, body, incoming: typed(peer, body),
      fromMe: false, transport, t })).toMatchObject({ handled: false });
    await engine.handleFlowInput(typed(peer, '+'), '+');
    expect(await typedRun.state()).toMatchObject({ currentStepId: 'done', data: { pick: ['b'], note: '+' } });

    const commandRun = await startCapturing({ ...def, flowType: binding + '-text-skip-command' });
    await commandRun.answer(incoming(peer, commandRun.sent[0]!.parent, 'w1'));
    await engine.handleFlowInput(typed(peer, '/skip'), '/skip');
    expect(await commandRun.state()).toMatchObject({ currentStepId: 'done', data: { note: null } });
  });
  it('adds Skip to a text step\'s reply menu, and a stale Skip from an earlier menu does nothing', async () => {
    const records = ['Lisbon Wall', 'Porto Rocks', 'Faro Gym', 'Sintra Boulders'];
    const def: FlowDefinition = {
      t, flowType: binding + '-reply-skip', initialStepId: 'gym', context: 'private', timeoutMinutes: 10,
      steps: {
        gym: { id: 'gym', kind: 'text', prompt: 'Which gym?', nextStepId: 'done', navigation: { skip: 'option' },
          promptMessageForState: () => ({ text: 'Which gym?', replyChoices: records.map((label, index) => ({ label, input: String(index + 1) })) }),
          resolveSkippedInput: () => ({ status: 'use-value', value: null }),
          resolveInput: ({ input }) => ({ status: 'use-value', value: records[Number(input) - 1] ?? input }) },
        done: { id: 'done', kind: 'text', prompt: 'Done' }
      }
    };
    const run = await startCapturing(def);
    const menu = run.sent[0]!;
    expect(menu.prompt).toMatchObject({ kind: 'inline-form', body: 'Which gym?',
      fields: [{ choices: [...records, 'core.flow.skipChoice'].map(title => ({ title })) }] });
    if (menu.prompt.kind !== 'inline-form') throw new Error('Expected the gym form');
    await run.answer(formReply(menu.parent, { [menu.prompt.fields[0]!.id]: 'w5' }));
    expect(await run.state()).toMatchObject({ currentStepId: 'done', data: { gym: null } });

    const picked = await startCapturing({ ...def, flowType: binding + '-reply-pick' });
    const form = picked.sent[0]!;
    if (form.prompt.kind !== 'inline-form') throw new Error('Expected the gym form');
    await picked.answer(formReply(form.parent, { [form.prompt.fields[0]!.id]: 'w2' }));
    expect(await picked.state()).toMatchObject({ currentStepId: 'done', data: { gym: 'Porto Rocks' } });
    // Skip from the menu already answered is refused: the flow has moved on.
    expect(await manager.observeNativeReply(formReply(form.parent, { [form.prompt.fields[0]!.id]: 'w5' }), transport))
      .not.toMatchObject({ locked: true });
  });
  it('sends a text step as the plugin wrote it when controls can\'t be shown: no core lines, no control entries', async () => {
    engine.useNativeControlPolicy(async () => ({ ...DEFAULT_NATIVE_CONTROL_POLICY, form: false, buttons: false }));
    try {
      const before = transport.sentMessages.length;
      const run = await startCapturing({
        t, flowType: binding + '-text-skip-plain', initialStepId: 'gym', context: 'private', timeoutMinutes: 10,
        steps: {
          gym: { id: 'gym', kind: 'text', prompt: 'Which gym?', nextStepId: 'done', navigation: { skip: 'option' },
            resolveSkippedInput: () => ({ status: 'use-value', value: null }),
            resolveInput: ({ input }) => ({ status: 'use-value', value: input }) },
          done: { id: 'done', kind: 'text', prompt: 'Done' }
        }
      });
      expect(run.sent).toEqual([]);
      const texts = transport.sentMessages.slice(before).filter(message => message.kind === 'text').map(message => (message.payload as { text: string }).text);
      expect(texts).toEqual(['Which gym?']);
      await engine.handleFlowInput(typed(peer, '/skip'), '/skip');
      expect(await run.state()).toMatchObject({ currentStepId: 'done', data: { gym: null } });
    } finally {
      engine.useNativeControlPolicy(async () => DEFAULT_NATIVE_CONTROL_POLICY);
    }
  });
  it('uses a form for three searchable choices with Back and buttons for filtered results', async () => {
    const labels = ['Cabo da Roca', 'Costa de Cascais', 'Serra de Sintra'];
    let matches = labels;
    const def: FlowDefinition = {
      t: key => key === 'core.flow.backChoice' ? 'Voltar atrás' : t(key),
      flowType: binding + '-searchable', initialStepId: 'pick', context: 'private', timeoutMinutes: 10,
      steps: {
        pick: pick('pick', ['rock', 'plastic'], 'region'),
        region: { id: 'region', kind: 'text', prompt: 'Onde? (Região)', nextStepId: 'done',
          promptMessageForState: () => ({ text: 'Onde? (Região)',
            replyChoices: matches.map(label => ({ label, input: `place:${labels.indexOf(label)}` })) }),
          resolveInputAsync: async ({ input }) => {
            if (input === 'Sintra') {
              matches = labels.slice(-1);
              return { status: 'error', reprompt: true, reply: 'Serra de Sintra' };
            }
            if (input.startsWith('place:')) return { status: 'use-value', value: { location: labels[Number(input.slice(6))] } };
          } },
        done: { id: 'done', kind: 'text', prompt: 'Done' }
      }
    };
    const run = await startCapturing(def);
    await run.answer(incoming(peer, run.sent[0]!.parent, 'w1'));
    const full = run.sent[1]!;
    expect(full.prompt).toMatchObject({ kind: 'inline-form', fields: [{ choices: [...labels, 'Voltar atrás'].map(title => ({ title })) }] });
    if (full.prompt.kind !== 'inline-form') throw new Error('Expected the region choice form');
    await run.answer(formReply(full.parent, { [full.prompt.fields[0]!.id]: 'w2' }));
    expect(await run.state()).toMatchObject({ currentStepId: 'done', data: { region: { location: labels[1] } } });

    await engine.handleFlowInput(typed(peer, '/back'), '/back');
    const old = run.sent[3]!;
    expect(old.prompt.kind).toBe('inline-form');
    const search = typed(peer, 'Sintra');
    expect(await manager.observePlainReply({ chatId: peer, voterWid: peer, body: 'Sintra', incoming: search,
      fromMe: false, transport, t })).toMatchObject({ handled: false });
    await engine.handleFlowInput(search, 'Sintra');
    const filtered = run.sent[4]!;
    expect(filtered.prompt).toMatchObject({ kind: 'buttons', choices: [{ title: 'Serra de Sintra' }, { title: 'Voltar atrás' }] });
    expect(await manager.observeNativeReply(incoming(peer, old.parent, 'w2'), transport)).not.toMatchObject({ locked: true });
    await run.answer(incoming(peer, filtered.parent, 'w1'));
    expect(await run.state()).toMatchObject({ currentStepId: 'done', data: { region: { location: labels[2] } } });

    matches = labels;
    const first = await startCapturing({ ...def, flowType: binding + '-searchable-first', initialStepId: 'region' });
    await engine.handleFlowInput(typed(peer, 'Sintra'), 'Sintra');
    expect(first.sent[1]!.prompt).toMatchObject({ kind: 'buttons', choices: [{ title: 'Serra de Sintra' }] });
    await first.answer(incoming(peer, first.sent[1]!.parent, 'w1'));
    expect(await first.state()).toMatchObject({ currentStepId: 'done', data: { region: { location: labels[2] } } });
  });
  it('resolves a searchable choice from the fallback poll when native forms are off', async () => {
    const choices = ['Cabo da Roca', 'Costa de Cascais', 'Serra de Sintra', 'Peninha'];
    engine.useNativeControlPolicy(async () => ({ ...DEFAULT_NATIVE_CONTROL_POLICY, form: false }));
    try {
      const run = await startCapturing({
        t, flowType: binding + '-searchable-poll', initialStepId: 'region', context: 'private', timeoutMinutes: 10,
        steps: {
          region: { id: 'region', kind: 'text', prompt: 'Onde?', nextStepId: 'done',
            promptMessageForState: () => ({ text: 'Onde?', replyChoices: choices.map((label, index) => ({ label, input: `place:${index}` })) }),
            resolveInput: ({ input }) => ({ status: 'use-value', value: choices[Number(input.slice(6))] }) },
          done: { id: 'done', kind: 'text', prompt: 'Done' }
        }
      });
      expect(run.sent).toEqual([]);
      const poll = await db.flowPromptMessage.findFirstOrThrow({ where: { messageKind: 'poll', flowPrompt: { flowSessionId: run.flowSessionId } } });
      const optionName = '2) Costa de Cascais';
      expect(transport.sentMessages.at(-1)).toMatchObject({ kind: 'poll', payload: { options: expect.arrayContaining([optionName]) } });
      const response = await manager.observeVote({ pollWaMsgId: poll.pollWaMsgId, voterWid: peer,
        selectedOptions: [], selectedOptionIds: [], selectedOptionNames: [optionName], selectedOptionNumbers: [] }, transport);
      expect(response).toMatchObject({ handled: true, locked: true });
      if (response.handled && response.locked) expect(await engine.dispatchPromptLock(response.lock, transport)).toBe(true);
      expect(await run.state()).toMatchObject({ currentStepId: 'done', data: { region: choices[1] } });
    } finally {
      engine.useNativeControlPolicy(async () => DEFAULT_NATIVE_CONTROL_POLICY);
    }
  });
  const bundled = (flowType: string): FlowDefinition => ({
    t, flowType: binding + flowType, initialStepId: 'span', context: 'private', timeoutMinutes: 10,
    steps: { span: pick('span', ['day', 'multi', 'week', 'month'], 'place'), place: pick('place', ['a', 'b', 'c'], 'done'), done: { id: 'done', kind: 'text', prompt: 'Done' } }
  });
  it('groups short independent choices on the first screen and after an earlier answer', async () => {
    const def = bundled('-bundle-short');
    def.steps.span = pick('span', ['day', 'week'], 'place');
    def.steps.place = pick('place', ['a', 'b'], 'done');
    const first = await startCapturing(def);
    expect(first.sent[0]!.prompt).toMatchObject({ kind: 'inline-form', fields: [{ id: 'f1' }, { id: 'f2' }] });

    const later = await startCapturing({ ...def, flowType: binding + '-bundle-after-answer', initialStepId: 'intro',
      steps: { ...def.steps, intro: { id: 'intro', kind: 'text', prompt: 'Name?', nextStepId: 'span' } } });
    await engine.handleFlowInput(typed(peer, 'Arthur'), 'Arthur');
    expect(later.sent[0]!.prompt).toMatchObject({ kind: 'inline-form', body: expect.stringContaining('/back'),
      fields: [{ id: 'f1' }, { id: 'f2' }] });
    await engine.handleFlowInput(typed(peer, '/back'), '/back');
    expect(await later.state()).toMatchObject({ currentStepId: 'intro' });
    await engine.handleFlowInput(typed(peer, 'Anna'), 'Anna');
    await later.answer(formReply(later.sent[1]!.parent, { f1: 'c2', f2: 'c1' }));
    expect(await later.state()).toMatchObject({ currentStepId: 'done', data: { intro: 'Anna', span: ['week'], place: ['a'] } });
  });
  it('keeps bundled plugin questions and omits the generic form instruction', async () => {
    const run = await startCapturing(bundled('-plugin-copy'), 'test.event-forms');
    expect(run.sent[0]!.prompt).toMatchObject({
      kind: 'inline-form', body: 'span?', fields: [{ label: 'span?' }, { label: 'place?' }]
    });
    expect(run.sent[0]!.prompt).not.toHaveProperty('title');
    const prompt = await db.flowPrompt.findFirstOrThrow({ where: { flowSessionId: run.flowSessionId } });
    expect(prompt.optionsJson).toEqual([expect.objectContaining({ suppressLockNotice: true })]);
    await run.answer(formReply(run.sent[0]!.parent, { f1: 'c2', f2: 'c3' }));
    expect(await run.state()).toMatchObject({ currentStepId: 'done' });
  });
  it('sends choice questions every answer leads to as one native form, and applies it like separate taps', async () => {
    const run = await startCapturing(bundled('-bundle'));
    expect(run.sent.map(({ prompt }) => prompt)).toEqual([expect.objectContaining({
      kind: 'inline-form', fields: [expect.objectContaining({ id: 'f1', label: 'span?' }), expect.objectContaining({ id: 'f2', label: 'place?' })]
    })]);
    await run.answer(formReply(run.sent[0]!.parent, { f1: 'c2', f2: 'c3' }));
    const state = await run.state();
    expect(state).toMatchObject({ currentStepId: 'done', history: ['span', 'place'], data: { span: ['multi'], place: ['c'] } });
    expect(state.navigationStack?.map((checkpoint) => checkpoint.stepId)).toEqual(['span', 'place']);
    expect(state.data.__coreFormBundle).toBeUndefined();
  });
  it('sends the same form when the flow belongs to a command conversation, as every command\'s flow does', async () => {
    // A command conversation left a blank delivery option on the question, which made every native control ineligible:
    // forms and tap confirmations, which have no other presentation, then failed before anything was sent.
    const run = await startCapturing({ ...bundled('-bundle-command'),
      interactionPolicy: { kind: 'guided', resultAudience: 'requester', conversationAudience: 'requester' } });
    const session = await db.flowSession.findUniqueOrThrow({ where: { id: run.flowSessionId } });
    expect(session.commandConversationId).toBeTruthy();
    expect(run.sent.map(({ prompt }) => prompt.kind)).toEqual(['inline-form']);
    expect(await db.flowPrompt.count({ where: { flowSessionId: run.flowSessionId } })).toBe(1);
    await run.answer(formReply(run.sent[0]!.parent, { f1: 'c1', f2: 'c2' }));
    expect(await run.state()).toMatchObject({ currentStepId: 'done', data: { span: ['day'], place: ['b'] } });
  });
  it('applies a form WhatsApp Web answered without quoting it to the sender\'s one open form with those fields', async () => {
    const run = await startCapturing(bundled('-bundle-web'));
    const unquoted = (answers: Record<string, string | string[]>) => {
      const { replyTo: _replyTo, ...message } = formReply('', answers) as NormalizedMessage & { nativeContent: { parentId?: string } };
      return { ...message, nativeContent: { kind: 'form-response', form: 'form_message', answers } } as unknown as NormalizedMessage;
    };
    // Answers for fields this form doesn't have belong to no open form: the typed-reply path takes them.
    expect(await manager.observeNativeReply(unquoted({ f1: 'c1', f9: 'c1' }), transport)).toMatchObject({ handled: false });
    await run.answer(unquoted({ f1: 'c1', f2: 'c2' }));
    expect(await run.state()).toMatchObject({ currentStepId: 'done', data: { span: ['day'], place: ['b'] } });
    // Answered: a second copy finds no open form.
    expect(await manager.observeNativeReply(unquoted({ f1: 'c2', f2: 'c1' }), transport)).toMatchObject({ handled: false });
  });
  it('routes a wrapped unquoted response once, checking the field IDs before matching', async () => {
    const run = await startCapturing(bundled('-bundle-wrapped'));
    const unquoted = (response: string) => {
      const { replyTo: _replyTo, ...message } = formReply('', { response });
      return { ...message, nativeContent: { kind: 'form-response', form: 'form_message', answers: { response } } } as NormalizedMessage;
    };
    for (const response of ['{', '{"f1":"c1","f9":"c1"}'])
      expect(await manager.observeNativeReply(unquoted(response), transport)).toMatchObject({ handled: false });
    const reply = unquoted('{"f2":"c1","f1":"c1"}');
    await run.answer(reply);
    expect(await run.state()).toMatchObject({ currentStepId: 'done', data: { span: ['day'], place: ['a'] } });
    expect(await manager.observeNativeReply(reply, transport)).toMatchObject({ handled: false });
  });
  it('asks the rest of an engine form one question at a time when it comes back without its first answer', async () => {
    const run = await startCapturing(bundled('-bundle-partial'));
    await run.answer(formReply(run.sent[0]!.parent, { f2: 'c1' }));
    expect(await run.state()).toMatchObject({ currentStepId: 'span', data: { __coreAskAlone: ['span', 'place'] } });
    expect(run.sent.map(({ prompt }) => prompt.kind)).toEqual(['inline-form', 'inline-form']);
    const span = run.sent[1]!.prompt;
    if (span.kind !== 'inline-form') throw new Error('Expected the span choice form');
    await run.answer(formReply(run.sent[1]!.parent, { [span.fields[0]!.id]: 'w1' }));
    // The second form has four choices, with Back first.
    const place = run.sent[2]!.prompt;
    if (place.kind !== 'inline-form') throw new Error('Expected the place choice form');
    expect(place.fields[0]!.choices[0]!.title).toBe('core.flow.backChoice');
    await run.answer(formReply(run.sent[2]!.parent, { [place.fields[0]!.id]: 'w3' }));
    expect(await run.state()).toMatchObject({ currentStepId: 'done', data: { span: ['day'], place: ['b'] } });
  });
  it('keeps an engine form open when the person types something else, and still applies the form', async () => {
    const run = await startCapturing(bundled('-bundle-typed'));
    const prompt = await db.flowPrompt.findFirstOrThrow({ where: { flowSessionId: run.flowSessionId, stepId: 'span' } });
    // The person answers someone else in the chat while the form is open.
    const before = transport.sentMessages.length;
    await engine.handleFlowInput(typed(peer, 'Ya'), 'Ya');
    expect(transport.sentMessages.slice(before)).toEqual([expect.objectContaining({ kind: 'text',
      payload: expect.objectContaining({ text: 'core.flow.choice.unrecognized' }) })]);
    expect(await db.flowPrompt.findUniqueOrThrow({ where: { id: prompt.id } })).toMatchObject({ status: 'OPEN' });
    expect((await run.state()).data.__coreTypedOnly).toBeUndefined();
    expect(run.sent.map(({ prompt }) => prompt.kind)).toEqual(['inline-form']);
    await run.answer(formReply(run.sent[0]!.parent, { f1: 'c1', f2: 'c3' }));
    expect(await run.state()).toMatchObject({ currentStepId: 'done', data: { span: ['day'], place: ['c'] } });
  });
  it('lets WABP choose a tap confirmation, unless the account turned the confirm button off', async () => {
    const def: FlowDefinition = {
      t, flowType: binding + '-confirm', initialStepId: 'sure', context: 'private', timeoutMinutes: 10,
      steps: { sure: { id: 'sure', kind: 'confirmation', prompt: 'Sure?' } }
    };
    const tapped = await startCapturing(def);
    expect(tapped.sent.map(({ prompt }) => prompt.kind)).toEqual(['buttons']);
    await tapped.answer(incoming(peer, tapped.sent[0]!.parent, 'w1'));
    expect((await db.flowSession.findUniqueOrThrow({ where: { id: tapped.flowSessionId } })).status).toBe('COMPLETED');
    engine.useNativeControlPolicy(async () => ({ ...DEFAULT_NATIVE_CONTROL_POLICY, confirmation: false }));
    try {
      const typedRun = await startCapturing(def);
      expect(typedRun.sent).toEqual([]);
      expect((await typedRun.state()).promptDelivery).toMatchObject({ confirmationMode: 'typed' });
      expect(transport.sentMessages.at(-1)).toMatchObject({ kind: 'text', payload: { text: expect.stringContaining('Sure?') } });
    } finally {
      engine.useNativeControlPolicy(async () => DEFAULT_NATIVE_CONTROL_POLICY);
    }
  });
  it('plans a question as if it were not native when the account turned that control type off', async () => {
    manager.nativeControlPolicy = async () => ({ ...DEFAULT_NATIVE_CONTROL_POLICY, buttons: false });
    try {
      const input = {
        purpose: binding, question: 'Turned off', options: [{ id: 'one', label: 'One' }, { id: 'two', label: 'Two' }],
        recipientWids: [peer], eligibleVoterIdentityIds: [actor], questionSendOptions: { idempotencyKey: randomUUID() }, announceLock: false
      };
      transport.sendNativePrompt.mockReset();
      await manager.prompt(input, transport);
      expect(transport.sendNativePrompt).not.toHaveBeenCalled();
      const prompt = await db.flowPrompt.findFirstOrThrow({ where: { deliveryKey: input.questionSendOptions.idempotencyKey } });
      const decision = parseFlowPromptDeliveryPlan(prompt.deliveryPlanJson)?.presentationDecisions[0];
      expect(decision?.mode).not.toBe('buttons');
      expect(decision?.reason).not.toBe('native_content_limits');
    } finally {
      delete manager.nativeControlPolicy;
    }
  });
  it('shows options that have pictures as a carousel, never inside an engine form', async () => {
    const image = (n: number) => 'true_' + peer + '_IMG' + n;
    const def: FlowDefinition = {
      t, flowType: binding + '-pictures', initialStepId: 'crag', context: 'private', timeoutMinutes: 10,
      steps: {
        crag: pick('crag', [], 'level', { options: [
          { label: 'North', value: 'n', imageId: image(1), description: 'Shady wall' },
          { label: 'South', value: 's', imageId: image(2) }
        ] }),
        level: pick('level', ['easy', 'hard'], 'done'),
        done: { id: 'done', kind: 'text', prompt: 'Done' }
      }
    };
    const web = vi.fn(async (chat: string, _message: unknown, stanza?: string) => ({ messageId: 'true_' + chat + '_' + stanza }));
    Object.assign(transport, { sendNativeWebMessage: web, canRenderNativeCarousel: vi.fn(async () => true) });
    try {
      const run = await startCapturing(def);
      expect(run.sent).toEqual([]);
      expect(web).toHaveBeenCalledTimes(1);
      expect(web.mock.calls[0]![1]).toMatchObject({ kind: 'carousel', body: 'crag?', cards: [
        { imageId: image(1), description: 'Shady wall', choices: [{ title: 'North' }] },
        { imageId: image(2), description: 'South', choices: [{ title: 'South' }] }
      ] });
    } finally {
      Object.assign(transport, { sendNativeWebMessage: undefined, canRenderNativeCarousel: undefined });
    }
  });
});
