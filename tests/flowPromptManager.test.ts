import { afterEach, describe, expect, it, vi } from 'vitest';
import { FlowPromptStatus, FlowSessionStatus, PollSelectionRule, type PrismaClient } from '@prisma/client';
import type { AuditLogger, AuditRecordInput } from '../src/platform/audit/auditLog';
import {
  FLOW_PROMPT_BACK_OPTION_ID,
  FlowPromptManager
} from '../src/adminBot/flows/flowPromptManager';
import { runtimeBoundPromptSubjectType } from '../src/adminBot/flows/runtimeBoundPrompt';
import { FlowEngine } from '../src/adminBot/flows/flowEngine';
import {
  WHATSAPP_POLL_MAX_OPTION_CODEPOINTS,
  WHATSAPP_POLL_MAX_TITLE_CODEPOINTS
} from '../src/platform/transport/pollContract';
import { TransportDeliveryError } from '../src/platform/transport/transportErrors';
import {
  MockTransportAdapter,
  type PollVoteReadback,
  type PollVoteEvent,
  type PollVoteUpdate
} from './support/transportTypes';
import type { NormalizedMessage } from './support/transportTypes';
import { createAssistantFlowChoiceHelp } from '../src/plugins/official/nl-assistant/flowHelp';
import { MemoryPluginEphemeralStore } from '../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import { parseAssistantConfig } from '../src/platform/nlAssistant/config';
import { IdentityAddressTestDouble } from './identityAddressTestDouble';
import type { TranslateFn } from '../src/platform/i18n';

describe('FlowPromptManager', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('answers clear questions and handles opt-in help without consuming the choice', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();
    const deliver = vi.fn(async () => undefined);
    fixture.manager.choiceHelp = createAssistantFlowChoiceHelp({
      appConfig: { RUNTIME_BINDING_ID: 'runtime' } as never,
      store: new MemoryPluginEphemeralStore(),
      authorize: async () => ({ scopeId: 'scope', config: parseAssistantConfig({ enabled: true }), locale: 'en' }),
      mentionsBot: async () => false,
      deliver
    });
    const chatId = 'owner@c.us';
    const prompt = await fixture.manager.prompt({
      purpose: 'test.flow', question: 'Choose a destination', options: [
        { id: 'yes', label: 'Yes', description: 'Publish the item' }, { id: 'no', label: 'No' }
      ], recipientWids: [chatId], eligibleVoterIdentityIds: ['identity:owner@c.us'], presentation: 'text'
    }, transport);
    const original = prompt.messageIds[0]!;
    const reply = (body: string, id: string, quotedMessageId = original, voterWid = chatId) =>
      fixture.manager.observeQuotedReply({ quotedMessageId, voterWid, body, transport, incoming: {
        id, body, chatId, senderWid: voterWid, authorWid: voterWid, fromMe: false, timestamp: new Date(),
        context: 'private', type: 'chat', hasMedia: false, links: [], mentions: [], replyTo: { messageId: quotedMessageId }
      } satisfies NormalizedMessage });
    await reply('What does option 1 mean?', 'question');
    expect(deliver).toHaveBeenCalledOnce();
    expect(JSON.stringify(deliver.mock.calls)).toContain('Publish the item');
    expect(fixture.flowPrompts[0].status).toBe(FlowPromptStatus.OPEN);
    await reply('9', 'error-1');
    expect(JSON.stringify(transport.sentMessages.at(-1)?.payload)).not.toContain('Want help');
    await reply('9', 'error-2');
    expect(JSON.stringify(transport.sentMessages.at(-1)?.payload)).toContain('Want help');
    const offer = fixture.messages.at(-1)!.pollWaMsgId;
    await reply('Yes', 'other', offer, 'other@c.us');
    expect(deliver).toHaveBeenCalledOnce();
    await reply('Yes', 'help-accepted', offer);
    expect(deliver).toHaveBeenCalledTimes(2);
    expect(fixture.flowPrompts[0].status).toBe(FlowPromptStatus.OPEN);
    await expect(reply('Yes', 'actual-choice')).resolves.toMatchObject({ handled: true, locked: true });
  });

  it('retains private reply ownership while a recoverable human choice is awaiting acknowledgement', async () => {
    const fixture = createFlowPromptFixture(undefined, 'runtime-1');
    const transport = new MockTransportAdapter();
    const engineFor = (runtimeBindingId: string) => new FlowEngine(transport, fixture.db, fixture.audit,
      undefined, runtimeBindingId, undefined, undefined, fixture.identityAddresses as never);
    const engine = engineFor('runtime-1');
    engine.registerPromptHandler('test.recoverable', () => true, { recoverLocked: true });
    const prompt = await fixture.manager.prompt({
      purpose: 'test.recoverable', subjectType: runtimeBoundPromptSubjectType({ runtimeBindingId: 'runtime-1', subjectType: 'RemoteChoice' }),
      subjectId: 'remote-session', question: 'Choose', options: numberedOptions(2), presentation: 'text',
      recipientWids: ['owner@c.us'], eligibleVoterIdentityIds: ['identity:owner@c.us']
    }, transport);
    const reply = { chatId: 'owner@c.us', voterWid: 'owner@c.us', body: '1', transport };
    expect(await engine.observePlainReply(reply)).toMatchObject({ handled: true, locked: true });
    for (const body of ['1', 'invalid choice']) {
      expect(await engine.observePlainReply({ ...reply, body }))
        .toEqual({ handled: true, locked: false, reason: 'already_closed' });
    }
    const ordinary = engineFor('runtime-1');
    ordinary.registerPromptHandler('test.recoverable', () => true);
    expect(await ordinary.observePlainReply(reply)).toEqual({ handled: false });
    const otherRuntime = engineFor('runtime-2');
    otherRuntime.registerPromptHandler('test.recoverable', () => true, { recoverLocked: true });
    expect(await otherRuntime.observePlainReply(reply)).toEqual({ handled: false });
    expect(await engine.observePlainReply({ ...reply, voterWid: 'unrelated@c.us' }))
      .toEqual({ handled: false });
    expect(await engine.observePlainReply({ ...reply, body: '/cancel' }))
      .toEqual({ handled: false });
    expect(fixture.flowPrompts[0].lockedOptionIdsJson).toEqual(['o1']);
    await fixture.manager.acknowledgePromptLock(prompt.flowPromptId);
    expect(await engine.observePlainReply(reply)).toEqual({ handled: false });
  });

  it.each(['keep', 'skip'] as const)('requires owned, canonical, exclusive %s controls', async control => {
    const fixture = createFlowPromptFixture();
    const option = { id: `core-flow-control-${control}`, label: control, control, exclusive: true as const, suppressLockNotice: true as const };
    const base = { purpose: 'test.navigation', question: 'Choose', recipientWids: ['owner@c.us'], eligibleVoterIdentityIds: ['identity:owner@c.us'] };
    await expect(fixture.manager.prompt({ ...base, options: [option] }, new MockTransportAdapter())).rejects.toThrow();
    for (const invalid of [{ ...option, id: 'business' }, { ...option, control: undefined }, { ...option, exclusive: undefined }]) {
      await expect(fixture.manager.prompt({ ...base, ...flowSessionPromptOwnership(), options: [invalid] }, new MockTransportAdapter())).rejects.toThrow();
    }
    expect(fixture.flowPrompts).toEqual([]);
  });

  it.each([
    { exclusive: undefined, suppressLockNotice: true },
    { exclusive: true, suppressLockNotice: undefined }
  ] as const)('rejects an unsafe Back control: %o', async (metadata) => {
    const fixture = createFlowPromptFixture();

    await expect(fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: [
        { id: FLOW_PROMPT_BACK_OPTION_ID, label: 'Go back', control: 'back', ...metadata },
        { id: 'continue', label: 'Continue' }
      ],
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, new MockTransportAdapter())).rejects.toThrow(
      'FlowPrompt Back controls must be exclusive and suppress lock notices.'
    );
    expect(fixture.flowPrompts).toEqual([]);
  });

  it.each([
    {
      options: [
        { ...flowBackOption(), id: 'back' },
        { id: 'continue', label: 'Continue' }
      ],
      error: `FlowPrompt Back controls must use option id ${FLOW_PROMPT_BACK_OPTION_ID}.`
    },
    {
      options: [
        { id: 'continue', label: 'Continue' },
        flowBackOption(),
        { id: 'other', label: 'Other' }
      ],
      error: 'FlowPrompt Back controls must be the first or last option.'
    }
  ] as const)('rejects a non-canonical Back option: $error', async ({ options, error }) => {
    const fixture = createFlowPromptFixture();
    await expect(fixture.manager.prompt({
      purpose: 'test.decision',
      ...flowSessionPromptOwnership(),
      question: 'Choose one',
      options: [...options],
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us']
    }, new MockTransportAdapter())).rejects.toThrow(error);
    expect(fixture.flowPrompts).toEqual([]);
  });

  it('reserves the canonical Back option id from ordinary and free-text options', async () => {
    const fixture = createFlowPromptFixture();
    const expected = `FlowPrompt option id ${FLOW_PROMPT_BACK_OPTION_ID} is reserved for the Back control.`;
    const promptBase = {
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us']
    };

    await expect(fixture.manager.prompt({
      ...promptBase,
      options: [{ id: FLOW_PROMPT_BACK_OPTION_ID, label: 'Business option' }]
    }, new MockTransportAdapter())).rejects.toThrow(expected);
    await expect(fixture.manager.prompt({
      ...promptBase,
      options: [],
      freeTextOption: { id: FLOW_PROMPT_BACK_OPTION_ID }
    }, new MockTransportAdapter())).rejects.toThrow(expected);
    expect(fixture.flowPrompts).toEqual([]);
  });

  it('rejects Back controls outside the exact engine-owned FlowSession prompt shape', async () => {
    const fixture = createFlowPromptFixture(undefined, 'runtime-1');
    const promptBase = {
      purpose: 'test.decision',
      question: 'Choose one',
      options: [flowBackOption(), { id: 'continue', label: 'Continue' }],
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us']
    };

    await expect(fixture.manager.prompt({
      ...promptBase,
      subjectId: 'subject-1'
    }, new MockTransportAdapter())).rejects.toThrow(
      'FlowPrompt Back controls require an exact session-owned prompt identity.'
    );
    await expect(fixture.manager.prompt({
      ...promptBase,
      ...flowSessionPromptOwnership('runtime-2')
    }, new MockTransportAdapter())).rejects.toThrow(
      'FlowPrompt Back controls require the runtime-bound FlowSession subject.'
    );
    expect(fixture.flowPrompts).toEqual([]);

    const unboundManagerFixture = createFlowPromptFixture();
    await expect(unboundManagerFixture.manager.prompt({
      ...promptBase,
      ...flowSessionPromptOwnership('runtime-2')
    }, new MockTransportAdapter())).rejects.toThrow(
      'FlowSession flow-session-1 is not active for prompt creation.'
    );
    expect(unboundManagerFixture.flowPrompts).toEqual([]);
  });

  it('uses submitted numbered text instead of polls for private multiple-choice prompts', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    const prompt = await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose options',
      options: numberedOptions(12),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.MULTIPLE,
      minSelections: 2,
      maxSelections: 3,
      maxOptionsPerPoll: 5
    }, transport);

    expect(prompt).toMatchObject({
      messageIds: [
        mockMessageId('owner@c.us', 'mock-text-1'),
        mockMessageId('owner@c.us', 'mock-text-2')
      ],
      hasPollMessages: false
    });
    expect(transport.sentMessages).toMatchObject([
      {
        chatId: 'owner@c.us',
        kind: 'text',
        payload: {
          text: 'Choose options'
        }
      },
      {
        chatId: 'owner@c.us',
        kind: 'text',
        payload: {
          text: numberedOptions(12)
            .map((option, index) => `*${index + 1}*) ${option.label}`)
            .join('\n') + '\n\nSend between 2 and 3 numbers in one message, for example 1 2.'
        }
      }
    ]);
    expect(transport.sentMessages.some((message) => message.kind === 'poll')).toBe(false);
    expect(fixture.messages.map((message) => message.messageKind)).toEqual(['text', 'text']);
    expect(fixture.auditRecords.at(-1)?.metadataJson).toMatchObject({
      presentationDecisions: [{
        recipientWid: 'owner@c.us',
        mode: 'text',
        reason: 'multiple_requires_submission'
      }]
    });
    expect(fixture.db.$transaction).not.toHaveBeenCalled();
    expect(fixture.db.$queryRaw).not.toHaveBeenCalled();
  });

  it('schedules delayed reconciliation for every flow prompt prompt when a queue is configured', async () => {
    const queue = {
      add: vi.fn().mockResolvedValue(undefined)
    };
    const fixture = createFlowPromptFixture(queue);
    const transport = new MockTransportAdapter();

    const prompt = await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    expect(queue.add).toHaveBeenCalledWith(
      'flowPrompt.reconcile',
      { type: 'flowPrompt.reconcile', payload: { flowPromptId: prompt.flowPromptId } },
      expect.objectContaining({
        delay: 5_000,
        jobId: `flowPrompt.reconcile%3A${prompt.flowPromptId}%3A0`
      })
    );
  });

  it('durably expires a standalone prompt and sends one localized idempotent notice', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-07T21:00:00.000Z'));
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const fixture = createFlowPromptFixture(queue);
    const transport = new MockTransportAdapter();
    const expiresAt = new Date('2026-08-07T21:30:00.000Z');

    const prompt = await fixture.manager.prompt({
      purpose: 'test.expiring',
      subjectId: 'subject-expiring',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      expiresAt,
      t: (key) => key === 'core.flow.expired' ? 'Localized expiry.' : key
    }, transport);

    expect(fixture.flowPrompts[0]).toMatchObject({
      expirationNoticeText: 'Localized expiry.',
      expirationNoticeSentAt: null
    });
    expect(queue.add).toHaveBeenCalledWith(
      'flowPrompt.expire',
      { type: 'flowPrompt.expire', payload: { flowPromptId: prompt.flowPromptId } },
      expect.objectContaining({
        delay: 30 * 60_000,
        jobId: `flowPrompt.expire%3A${prompt.flowPromptId}%3A${expiresAt.getTime()}`
      })
    );

    vi.setSystemTime(expiresAt);
    await expect(fixture.manager.expireIfDue(prompt.flowPromptId, transport, expiresAt))
      .resolves.toEqual({ status: 'expired', flowPromptId: prompt.flowPromptId, noticeSent: true });
    await expect(fixture.manager.expireIfDue(prompt.flowPromptId, transport, expiresAt))
      .resolves.toEqual({ status: 'expired', flowPromptId: prompt.flowPromptId, noticeSent: true });

    expect(fixture.flowPrompts[0]).toMatchObject({
      status: FlowPromptStatus.EXPIRED,
      expirationNoticeSentAt: expiresAt,
      expirationNoticeLastError: null
    });
    expect(transport.sentMessages.filter((message) => (
      message.kind === 'text' && (message.payload as { text: string }).text === 'Localized expiry.'
    ))).toHaveLength(1);
  });

  it('retires only the snapshotted help prompts for this runtime and identity', async () => {
    const fixture = createFlowPromptFixture(undefined, 'runtime-1');
    const subjectType = runtimeBoundPromptSubjectType({ runtimeBindingId: 'runtime-1', subjectType: 'HelpNavigation', reconciliation: 'local' });
    const otherRuntime = runtimeBoundPromptSubjectType({ runtimeBindingId: 'runtime-2', subjectType: 'HelpNavigation', reconciliation: 'local' });
    const base = { purpose: 'core.help.navigation', subjectType, subjectId: 'legacy-subject', flowSessionId: null,
      eligibleVoterIdentityIdsJson: ['alice'], status: FlowPromptStatus.OPEN };
    fixture.flowPrompts.push(
      { ...base, id: 'old-help' },
      { ...base, id: 'locked-help', status: FlowPromptStatus.LOCKED },
      { ...base, id: 'other-identity', eligibleVoterIdentityIdsJson: ['bob'] },
      { ...base, id: 'other-runtime', subjectType: otherRuntime },
      { ...base, id: 'confirmation', purpose: 'events.confirm' },
      { ...base, id: 'actual-flow', flowSessionId: 'flow-session-1' }
    );
    const snapshot = await fixture.manager.listActiveStandalonePrompts({ purpose: base.purpose, subjectType, identityId: 'alice' });
    expect(snapshot.map(prompt => prompt.id)).toEqual(['old-help', 'locked-help']);
    fixture.flowPrompts.push({ ...base, id: 'replacement-help' });
    await fixture.manager.cancelStandalonePromptIds({ purpose: base.purpose, subjectType, ids: snapshot.map(prompt => prompt.id) });
    expect(fixture.flowPrompts.filter(prompt => prompt.status === FlowPromptStatus.CANCELLED).map(prompt => prompt.id))
      .toEqual(['old-help', 'locked-help']);
    expect(await fixture.manager.listActiveStandalonePrompts({ purpose: base.purpose, subjectType: otherRuntime, identityId: 'alice' })).toEqual([]);
  });

  it.each([false, true])('expires help silently, including legacy persisted notices (%s)', async (legacy) => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();
    const expiresAt = new Date(Date.now() + 60_000);
    const prompt = await fixture.manager.prompt({
      purpose: 'core.help.navigation', question: 'Help', options: numberedOptions(2),
      recipientWids: ['owner@c.us'], eligibleVoterIdentityIds: ['identity:owner@c.us'], expiresAt,
      t: () => 'O fluxo expirou.'
    }, transport);
    expect(fixture.flowPrompts[0].expirationNoticeText).toBeNull();
    if (legacy) fixture.flowPrompts[0].expirationNoticeText = 'O fluxo expirou.';
    const sent = transport.sentMessages.length;
    for (let retry = 0; retry < 2; retry++) {
      await expect(fixture.manager.expireIfDue(prompt.flowPromptId, transport, expiresAt))
        .resolves.toEqual({ status: 'expired', flowPromptId: prompt.flowPromptId, noticeSent: false });
    }
    expect(fixture.flowPrompts[0].status).toBe(FlowPromptStatus.EXPIRED);
    expect(transport.sentMessages).toHaveLength(sent);
  });

  it('leaves session-owned prompt expiry to its FlowSession', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();
    const expiresAt = new Date('2026-08-07T21:30:00.000Z');

    const prompt = await fixture.manager.prompt({
      purpose: 'test.session-owned',
      flowSessionId: 'flow-session-1',
      stepId: 'choice',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      expiresAt,
      t: (key) => key === 'core.flow.expired' ? 'Must not be persisted.' : key
    }, transport);

    expect(fixture.flowPrompts[0]?.expirationNoticeText).toBeNull();
    await expect(fixture.manager.expireIfDue(prompt.flowPromptId, transport, expiresAt))
      .resolves.toEqual({ status: 'session-owned', flowPromptId: prompt.flowPromptId });
    expect(transport.sentMessages.some((message) => (
      message.kind === 'text' && (message.payload as { text: string }).text === 'Must not be persisted.'
    ))).toBe(false);
    const lockSql = fixture.db.$queryRaw.mock.calls[0]?.[0] as { strings?: string[] } | undefined;
    expect(lockSql?.strings?.join(' ')).toContain('FOR UPDATE');
  });

  it('does not create a session-owned prompt when concurrent cancellation wins the session lock', async () => {
    const fixture = createFlowPromptFixture(undefined, 'runtime-1');
    const transport = new MockTransportAdapter();
    let releaseCancellation!: () => void;
    const cancellationBlocked = new Promise<void>((resolve) => {
      releaseCancellation = resolve;
    });
    let cancellationStarted!: () => void;
    const started = new Promise<void>((resolve) => {
      cancellationStarted = resolve;
    });
    const cancellation = fixture.db.$transaction(async () => {
      fixture.flowSessions[0].status = FlowSessionStatus.CANCELLED;
      cancellationStarted();
      await cancellationBlocked;
    });
    await started;

    const prompting = fixture.manager.prompt({
      purpose: 'test.session-owned',
      flowSessionId: 'flow-session-1',
      stepId: 'choice',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us']
    }, transport);
    await vi.waitFor(() => {
      expect(fixture.db.$transaction).toHaveBeenCalledTimes(2);
    });
    releaseCancellation();
    await cancellation;

    await expect(prompting).rejects.toThrow('FlowSession flow-session-1 is not active for prompt creation.');
    expect(fixture.flowPrompts).toEqual([]);
    expect(transport.sentMessages).toEqual([]);
  });

  it('does not create a session-owned prompt for another runtime binding', async () => {
    const fixture = createFlowPromptFixture(undefined, 'runtime-1');
    fixture.flowSessions[0].runtimeBindingId = 'runtime-2';

    await expect(fixture.manager.prompt({
      purpose: 'test.session-owned',
      flowSessionId: 'flow-session-1',
      stepId: 'choice',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us']
    }, new MockTransportAdapter())).rejects.toThrow(
      'FlowSession flow-session-1 is not active for prompt creation.'
    );

    expect(fixture.flowPrompts).toEqual([]);
  });

  it('does not open a pending prompt after its owning session becomes inactive', async () => {
    const fixture = createFlowPromptFixture(undefined, 'runtime-1');
    class CancellingTransport extends MockTransportAdapter {
      override async sendPoll(...args: Parameters<MockTransportAdapter['sendPoll']>) {
        const sent = await super.sendPoll(...args);
        fixture.flowSessions[0].status = FlowSessionStatus.CANCELLED;
        return sent;
      }
    }

    const result = await fixture.manager.prompt({
      purpose: 'test.session-owned',
      flowSessionId: 'flow-session-1',
      stepId: 'choice',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us']
    }, new CancellingTransport());

    expect(result.deliveryCompletedNow).toBe(false);
    expect(fixture.flowPrompts[0]).toMatchObject({
      status: FlowPromptStatus.PENDING_DELIVERY,
      deliveryCompletedAt: null
    });
  });

  it('does not enqueue generic reconciliation when a prompt owns local readback', async () => {
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const fixture = createFlowPromptFixture(queue);

    await fixture.manager.prompt({
      purpose: 'core.help.navigation',
      subjectId: 'help-subject',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE,
      scheduleReconciliation: false
    }, new MockTransportAdapter());

    expect(queue.add).not.toHaveBeenCalled();
  });

  it('keeps a prompt pending when dispatch has no durable message receipt', async () => {
    const fixture = createFlowPromptFixture();
    class DroppingTransport extends MockTransportAdapter {
      override async sendPoll(...args: Parameters<MockTransportAdapter['sendPoll']>) {
        await super.sendPoll(...args);
        return {};
      }
    }

    await expect(fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE,
      t: (key) => key
    }, new DroppingTransport())).rejects.toThrow(/did not return a WhatsApp message id/);

    expect(fixture.flowPrompts[0]).toMatchObject({
      status: FlowPromptStatus.PENDING_DELIVERY,
      deliveryRoute: 'primary',
      deliveryLastOutcome: 'unknown'
    });
    expect(fixture.messages).toEqual([]);
    expect(fixture.auditRecords).toEqual([]);
  });

  it('keeps an ambiguously failed transport delivery pending on its primary route', async () => {
    const fixture = createFlowPromptFixture();
    class ThrowingTransport extends MockTransportAdapter {
      override async sendPoll(..._args: Parameters<MockTransportAdapter['sendPoll']>): Promise<never> {
        throw new Error('transport dispatch failed');
      }
    }

    await expect(fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE,
      t: (key) => key
    }, new ThrowingTransport())).rejects.toThrow('transport dispatch failed');

    expect(fixture.flowPrompts[0]).toMatchObject({
      status: FlowPromptStatus.PENDING_DELIVERY,
      deliveryRoute: 'primary',
      deliveryLastOutcome: 'unknown',
      deliveryLastError: 'transport dispatch failed'
    });
    expect(fixture.messages).toEqual([]);
    expect(fixture.auditRecords).toEqual([]);
  });

  it('keeps an accepted-but-unpersisted delivery pending for idempotent recovery', async () => {
    const fixture = createFlowPromptFixture();
    fixture.db.flowPromptMessage.create = vi.fn().mockRejectedValue(new Error('message persistence failed'));

    await expect(fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE,
      t: (key) => key
    }, new MockTransportAdapter())).rejects.toThrow('message persistence failed');

    expect(fixture.flowPrompts[0]).toMatchObject({
      status: FlowPromptStatus.PENDING_DELIVERY,
      deliveryRoute: 'primary',
      deliveryLastOutcome: 'unknown',
      deliveryLastError: 'message persistence failed'
    });
    expect(fixture.messages).toEqual([]);
    expect(fixture.auditRecords).toEqual([]);
  });

  it('keeps a completed prompt open when post-delivery reconciliation scheduling fails', async () => {
    const queue = {
      add: vi.fn().mockRejectedValue(new Error('reconciliation scheduling failed'))
    };
    const fixture = createFlowPromptFixture(queue);

    const prompt = await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE,
      t: (key) => key
    }, new MockTransportAdapter());

    expect(prompt).toMatchObject({
      deliveryCompletedNow: true,
      hasPollMessages: true
    });
    expect(fixture.flowPrompts[0]).toMatchObject({
      status: FlowPromptStatus.OPEN,
      deliveryRoute: 'primary',
      deliveryLastOutcome: 'accepted'
    });
    expect(fixture.messages).toHaveLength(1);
    expect(fixture.auditRecords).toEqual([]);
  });

  it('locks a multiple-choice prompt from one submitted numeric reply', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter('bot@mock', [], [
      { wid: '351999000101@c.us', displayName: 'Diogo Batista' }
    ]);

    await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose options',
      options: numberedOptions(12),
      recipientWids: ['351999000101@c.us'],
      eligibleVoterIdentityIds: ['identity:351999000101@c.us'],
      selectionRule: PollSelectionRule.MULTIPLE,
      minSelections: 3,
      maxSelections: 3,
      maxOptionsPerPoll: 5
    }, transport);

    const result = await fixture.manager.observePlainReply({
      chatId: '351999000101@c.us',
      voterWid: '351999000101@c.us',
      body: '2, 7 and 12',
      transport
    });

    expect(result).toMatchObject({
      handled: true,
      locked: true,
      lock: {
        selectedOptions: [
          { id: 'o2', label: 'Option 2', number: 2 },
          { id: 'o7', label: 'Option 7', number: 7 },
          { id: 'o12', label: 'Option 12', number: 12 }
        ]
      }
    });
    expect(fixture.flowPrompts[0]).toMatchObject({
      status: FlowPromptStatus.LOCKED,
      lockedByIdentityId: 'identity:351999000101@c.us',
      lockedByWid: '351999000101@c.us',
      lockedOptionIdsJson: ['o2', 'o7', 'o12'],
      lockedOptionLabelsJson: ['Option 2', 'Option 7', 'Option 12']
    });
    expect(transport.sentMessages).toHaveLength(2);
  });

  it('keeps a multiple-choice reply atomic and explains an incomplete submission', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose options',
      options: numberedOptions(4),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.MULTIPLE,
      minSelections: 2,
      maxSelections: 3
    }, transport);

    await expect(fixture.manager.observePlainReply({
      chatId: 'owner@c.us',
      voterWid: 'owner@c.us',
      body: '2',
      transport
    })).resolves.toEqual({ handled: true, locked: false, reason: 'invalid_selection' });

    expect(fixture.votes).toEqual([]);
    expect(transport.sentMessages.at(-1)).toMatchObject({
      kind: 'text',
      payload: {
        text: 'Select at least 2 option(s).\n\nSend between 2 and 3 numbers in one message, for example 1 2.'
      }
    });

    await expect(fixture.manager.observePlainReply({
      chatId: 'owner@c.us',
      voterWid: 'owner@c.us',
      body: '2 4',
      transport
    })).resolves.toMatchObject({ handled: true, locked: true });
    expect(fixture.flowPrompts[0]).toMatchObject({
      lockedOptionIdsJson: ['o2', 'o4']
    });
  });

  it('treats Back as an exclusive multiple-choice control and preserves it in recovered locks', async () => {
    const fixture = createFlowPromptFixture(undefined, 'runtime-1');
    const transport = new MockTransportAdapter();

    const prompt = await fixture.manager.prompt({
      purpose: 'test.decision',
      ...flowSessionPromptOwnership(),
      question: 'Choose options',
      options: [
        flowBackOption(),
        { id: 'o1', label: 'Option 1' },
        { id: 'o2', label: 'Option 2' },
        { id: 'o3', label: 'Option 3' }
      ],
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.MULTIPLE,
      minSelections: 2,
      maxSelections: 2
    }, transport);

    expect(fixture.flowPrompts[0]?.optionsJson[0]).toMatchObject({
      id: FLOW_PROMPT_BACK_OPTION_ID,
      label: 'Go back',
      number: 1,
      control: 'back',
      exclusive: true,
      suppressLockNotice: true
    });
    expect(transport.sentMessages[1]).toMatchObject({
      kind: 'text',
      payload: {
        text: '*1*) Go back\n*2*) Option 1\n*3*) Option 2\n*4*) Option 3\n\nSend between 2 and 2 numbers in one message, for example 2 3.\n\nChoose “Go back” by itself to return to the previous step.'
      }
    });

    await expect(fixture.manager.observePlainReply({
      chatId: 'owner@c.us',
      voterWid: 'owner@c.us',
      body: '1 2',
      transport
    })).resolves.toEqual({ handled: true, locked: false, reason: 'invalid_selection' });
    expect(fixture.flowPrompts[0]?.status).toBe(FlowPromptStatus.OPEN);
    expect(fixture.votes).toEqual([]);
    expect(transport.sentMessages.at(-1)).toMatchObject({
      kind: 'text',
      payload: {
        text: 'Select navigation option 1 by itself.\n\nSend between 2 and 2 numbers in one message, for example 2 3.\n\nChoose “Go back” by itself to return to the previous step.'
      }
    });

    const result = await fixture.manager.observePlainReply({
      chatId: 'owner@c.us',
      voterWid: 'owner@c.us',
      body: '1',
      transport
    });
    expect(result).toMatchObject({
      handled: true,
      locked: true,
      lock: {
        selectedOptions: [{
          id: FLOW_PROMPT_BACK_OPTION_ID,
          label: 'Go back',
          number: 1,
          control: 'back',
          exclusive: true,
          suppressLockNotice: true
        }]
      }
    });
    expect(transport.sentMessages).toHaveLength(3);

    await expect(fixture.manager.getLockedPromptLock(prompt.flowPromptId)).resolves.toMatchObject({
      selectedOptions: [{
        id: FLOW_PROMPT_BACK_OPTION_ID,
        label: 'Go back',
        number: 1,
        control: 'back',
        exclusive: true,
        suppressLockNotice: true
      }]
    });
  });

  it('preserves Back metadata through a poll lock and suppresses its lock notice', async () => {
    const fixture = createFlowPromptFixture(undefined, 'runtime-1');
    const transport = new MockTransportAdapter();
    const prompt = await fixture.manager.prompt({
      purpose: 'test.decision',
      ...flowSessionPromptOwnership(),
      question: 'Choose one',
      options: [
        flowBackOption(),
        { id: 'continue', label: 'Continue' }
      ],
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us', 'identity:other@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    expect(transport.sentMessages).toMatchObject([
      {
        kind: 'poll',
        payload: {
          question: 'Choose one',
          options: ['1) Go back', '2) Continue']
        }
      }
    ]);

    const pollMessageId = fixture.messages.find((message) => message.messageKind === 'poll')?.pollWaMsgId ?? '';
    const result = await fixture.manager.observeVote(
      pollVote(pollMessageId, 'owner@c.us', '1) Go back', 1),
      transport
    );
    expect(result).toMatchObject({
      handled: true,
      locked: true,
      lock: {
        selectedOptions: [{
          id: FLOW_PROMPT_BACK_OPTION_ID,
          label: 'Go back',
          number: 1,
          control: 'back',
          exclusive: true,
          suppressLockNotice: true
        }]
      }
    });
    expect(transport.sentMessages).toHaveLength(1);
    await expect(fixture.manager.getLockedPromptLock(prompt.flowPromptId)).resolves.toMatchObject({
      selectedOptions: [{ control: 'back', exclusive: true, suppressLockNotice: true }]
    });
  });

  it.each([
    {
      name: 'names-only exact rendered option',
      selectedOptionNames: ['2) Go back'],
      selectedOptionNumbers: []
    },
    {
      name: 'number plus ambiguous bare label',
      selectedOptionNames: ['Go back'],
      selectedOptionNumbers: [2]
    }
  ])('resolves a Back-label poll collision by $name', async ({ selectedOptionNames, selectedOptionNumbers }) => {
    const fixture = createFlowPromptFixture(undefined, 'runtime-1');
    const transport = new MockTransportAdapter();
    await fixture.manager.prompt({
      purpose: 'test.decision',
      ...flowSessionPromptOwnership(),
      question: 'Choose one',
      options: [
        flowBackOption(),
        { id: 'business-go-back', label: 'Go back' }
      ],
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);
    const pollMessageId = fixture.messages.find((message) => message.messageKind === 'poll')?.pollWaMsgId ?? '';
    const vote = pollVote(pollMessageId, 'owner@c.us', selectedOptionNames[0]!, 2);

    const result = await fixture.manager.observeVote({
      ...vote,
      selectedOptionNames,
      selectedOptionNumbers
    }, transport);

    expect(result).toMatchObject({
      handled: true,
      locked: true,
      lock: {
        selectedOptions: [{ id: 'business-go-back', label: 'Go back', number: 2 }]
      }
    });
    expect(fixture.flowPrompts[0]).toMatchObject({
      lockedOptionIdsJson: ['business-go-back']
    });
  });

  it('refuses to lock a multiple-choice prompt from a poll vote', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();
    const prompt = await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose options',
      options: numberedOptions(3),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.MULTIPLE,
      minSelections: 1,
      maxSelections: 3
    }, transport);
    const messageId = prompt.messageIds[0] ?? '';
    const persistedMessage = fixture.messages.find((message) => message.pollWaMsgId === messageId);
    persistedMessage.messageKind = 'poll';

    await expect(fixture.manager.observeVote(
      pollVote(messageId, 'owner@c.us', '1) Option 1', 1),
      transport
    )).resolves.toEqual({
      handled: true,
      locked: false,
      reason: 'unsupported_multiple_poll'
    });
    expect(fixture.flowPrompts[0]).toMatchObject({
      status: FlowPromptStatus.OPEN,
      lockedByWid: null,
      lockedOptionIdsJson: null
    });
    expect(fixture.votes).toEqual([]);
  });

  it('treats quoted free-text replies as selections only when the prompt opts in', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    await fixture.manager.prompt({
      purpose: 'test.location',
      subjectId: 'subject-1',
      question: 'Is the place in Sintra?',
      options: [
        { id: 'confirm', label: 'Yes' },
        { id: 'search', label: 'Search another place' }
      ],
      freeTextOption: { id: 'location-query' },
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    const result = await fixture.manager.observeQuotedReply({
      quotedMessageId: mockMessageId('owner@c.us', 'mock-poll-1'),
      voterWid: 'owner@c.us',
      body: 'Cascais',
      transport
    });

    expect(result).toMatchObject({
      handled: true,
      locked: true,
      lock: {
        selectedOptions: [{
          id: 'location-query',
          label: 'Cascais',
          number: 0,
          isFreeText: true
        }]
      }
    });
  });

  it('treats private plain free-text replies as selections when the prompt opts in', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    await fixture.manager.prompt({
      purpose: 'test.location',
      subjectId: 'subject-1',
      question: 'Is the place in Sintra?',
      options: [
        { id: 'confirm', label: 'Yes' },
        { id: 'search', label: 'Search another place' }
      ],
      freeTextOption: { id: 'location-query' },
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    const result = await fixture.manager.observePlainReply({
      chatId: 'owner@c.us',
      voterWid: 'owner@c.us',
      body: 'Cascais',
      transport
    });

    expect(result).toMatchObject({
      handled: true,
      locked: true,
      lock: {
        selectedOptions: [{
          id: 'location-query',
          label: 'Cascais',
          number: 0,
          isFreeText: true
        }]
      }
    });
  });

  it('takes a numbered reply as text when the prompt only accepts free text', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    await fixture.manager.prompt({
      purpose: 'test.question',
      subjectId: 'subject-1',
      question: 'Which do you prefer?\n1. Vote in the group\n2. Vote privately',
      options: [],
      freeTextOption: { id: 'answer' },
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    const result = await fixture.manager.observePlainReply({
      chatId: 'owner@c.us',
      voterWid: 'owner@c.us',
      body: '1',
      transport
    });

    expect(result).toMatchObject({
      handled: true,
      locked: true,
      lock: { selectedOptions: [{ id: 'answer', label: '1', isFreeText: true }] }
    });
  });

  it('passes quoted slash commands through without changing free-text prompts', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    await fixture.manager.prompt({
      purpose: 'test.location',
      subjectId: 'subject-1',
      question: 'Is the place in Sintra?',
      options: [
        { id: 'confirm', label: 'Yes' }
      ],
      freeTextOption: { id: 'location-query' },
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    const result = await fixture.manager.observeQuotedReply({
      quotedMessageId: mockMessageId('owner@c.us', 'mock-text-1'),
      voterWid: 'owner@c.us',
      body: '/cancel',
      transport
    });

    expect(result).toEqual({ handled: false });
    expect(fixture.flowPrompts[0]).toMatchObject({
      status: FlowPromptStatus.OPEN
    });
    expect(fixture.votes).toEqual([]);
    expect(transport.sentMessages).toHaveLength(2);
  });

  it('passes private plain slash commands through a standalone menu and keeps it open', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    await fixture.manager.prompt({
      purpose: 'core.help.navigation',
      subjectId: 'help-subject',
      question: 'Which topic?',
      options: [
        { id: 'stickers send', label: '/stickers send' },
        { id: 'stickers random', label: '/stickers random' }
      ],
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);
    const sentBefore = transport.sentMessages.length;

    const command = await fixture.manager.observePlainReply({
      chatId: 'owner@c.us',
      voterWid: 'owner@c.us',
      body: '/stickers send',
      transport,
      commandPassthroughPurposes: ['core.help.navigation']
    });
    expect(command).toEqual({ handled: false });
    expect(transport.sentMessages.length).toBe(sentBefore);
    expect(fixture.flowPrompts[0]).toMatchObject({ status: FlowPromptStatus.OPEN });

    // A number still answers the menu.
    const answer = await fixture.manager.observePlainReply({
      chatId: 'owner@c.us',
      voterWid: 'owner@c.us',
      body: '2',
      transport,
      commandPassthroughPurposes: ['core.help.navigation']
    });
    expect(answer.handled).toBe(true);
    expect(fixture.flowPrompts[0]).toMatchObject({ status: FlowPromptStatus.LOCKED, lockedOptionIdsJson: ['stickers random'] });
  });

  it('keeps slash text as the answer of a menu that did not opt in', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    await fixture.manager.prompt({
      purpose: 'test.session-owned',
      flowSessionId: 'flow-session-1',
      stepId: 'choice',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    const result = await fixture.manager.observePlainReply({
      chatId: 'owner@c.us',
      voterWid: 'owner@c.us',
      body: '/stickers send',
      transport,
      commandPassthroughPurposes: ['core.help.navigation']
    });
    expect(result.handled).toBe(true);
    expect(fixture.flowPrompts[0]).toMatchObject({ status: FlowPromptStatus.OPEN });
  });

  it('cancels open standalone menus for the actor in the chat, not flow prompts or other actors', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    await fixture.manager.prompt({
      purpose: 'core.help.navigation',
      subjectId: 'help-subject',
      question: 'Which topic?',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);
    await fixture.manager.prompt({
      purpose: 'test.session-owned',
      flowSessionId: 'flow-session-1',
      stepId: 'choice',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    expect(await fixture.manager.cancelOpenStandalonePrompts({ chatId: 'owner@c.us', voterWid: 'other@c.us' })).toBe(0);
    expect(await fixture.manager.cancelOpenStandalonePrompts({ chatId: 'owner@c.us', voterWid: 'owner@c.us' })).toBe(1);
    expect(fixture.flowPrompts.map((row) => row.status)).toEqual([FlowPromptStatus.CANCELLED, FlowPromptStatus.OPEN]);
    expect(await fixture.manager.cancelOpenStandalonePrompts({ chatId: 'owner@c.us', voterWid: 'owner@c.us' })).toBe(0);
  });

  it('passes private plain slash commands through without changing free-text prompts', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    await fixture.manager.prompt({
      purpose: 'test.location',
      subjectId: 'subject-1',
      question: 'Is the place in Sintra?',
      options: [
        { id: 'confirm', label: 'Yes' }
      ],
      freeTextOption: { id: 'location-query' },
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    const result = await fixture.manager.observePlainReply({
      chatId: 'owner@c.us',
      voterWid: 'owner@c.us',
      body: '/event',
      transport
    });

    expect(result).toEqual({ handled: false });
    expect(fixture.flowPrompts[0]).toMatchObject({
      status: FlowPromptStatus.OPEN
    });
    expect(fixture.votes).toEqual([]);
    expect(transport.sentMessages).toHaveLength(2);
  });

  it.each([
    ['plain', '/back'],
    ['plain', '/cancel'],
    ['plain', '/stop'],
    ['quoted', '/back'],
    ['quoted', '/cancel'],
    ['quoted', '/stop']
  ] as const)('passes %s %s through without changing strict choice prompts', async (replyKind, body) => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    const promptMessages = [...transport.sentMessages];
    expect(promptMessages.map((message) => message.kind)).toEqual(['poll']);

    const result = replyKind === 'quoted'
      ? await fixture.manager.observeQuotedReply({
        quotedMessageId: mockMessageId('owner@c.us', 'mock-poll-1'),
        voterWid: 'owner@c.us',
        body,
        transport
      })
      : await fixture.manager.observePlainReply({
        chatId: 'owner@c.us',
        voterWid: 'owner@c.us',
        body,
        transport
      });

    expect(result).toEqual({ handled: false });
    expect(fixture.flowPrompts[0]).toMatchObject({
      status: FlowPromptStatus.OPEN,
      lockedByWid: null,
      lockedOptionIdsJson: null
    });
    expect(fixture.votes).toEqual([]);
    expect(transport.sentMessages).toEqual(promptMessages);
  });

  it.each(['plain', 'quoted'] as const)(
    'handles a strict %s /event reply as an invalid selection',
    async (replyKind) => {
      const fixture = createFlowPromptFixture();
      const transport = new MockTransportAdapter();

      await fixture.manager.prompt({
        purpose: 'test.decision',
        subjectId: 'subject-1',
        question: 'Choose one',
        options: numberedOptions(2),
        recipientWids: ['owner@c.us'],
        eligibleVoterIdentityIds: ['identity:owner@c.us'],
        selectionRule: PollSelectionRule.SINGLE
      }, transport);

      const result = replyKind === 'quoted'
        ? await fixture.manager.observeQuotedReply({
          quotedMessageId: mockMessageId('owner@c.us', 'mock-poll-1'),
          voterWid: 'owner@c.us',
          body: '/event',
          transport
        })
        : await fixture.manager.observePlainReply({
          chatId: 'owner@c.us',
          voterWid: 'owner@c.us',
          body: '/event',
          transport
        });

      expect(result).toEqual({ handled: true, locked: false, reason: 'invalid_selection' });
      expect(fixture.flowPrompts[0]).toMatchObject({ status: FlowPromptStatus.OPEN });
      expect(transport.sentMessages.at(-1)).toMatchObject({
        kind: 'text',
        payload: {
          text: expect.stringContaining('I did not recognize that choice.')
        }
      });
    }
  );

  it('does not let an ineligible actor destroy a free-text prompt with a slash command', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    await fixture.manager.prompt({
      purpose: 'test.location',
      subjectId: 'subject-1',
      question: 'Where should I search?',
      options: [],
      freeTextOption: { id: 'location-query' },
      recipientWids: ['group@g.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    const result = await fixture.manager.observeQuotedReply({
      quotedMessageId: mockMessageId('group@g.us', 'mock-text-1'),
      voterWid: 'intruder@c.us',
      body: '/cancel',
      transport
    });

    expect(result).toEqual({ handled: false });
    expect(fixture.flowPrompts[0]).toMatchObject({
      status: FlowPromptStatus.OPEN,
      lockedByWid: null,
      lockedOptionIdsJson: null
    });
    expect(fixture.votes).toEqual([]);
    expect(transport.sentMessages).toHaveLength(1);
  });

  it('explains how to confirm, cancel or correct an assistant proposal and takes typed corrections silently', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    await fixture.manager.prompt({
      purpose: 'official.nl-assistant.task.confirm.v1',
      subjectType: 'AssistantTask',
      subjectId: 'workflow-1',
      question: '*Pergunta*\nComo se vai chamar o gato?\n\nPosso avançar?',
      options: [
        { id: 'confirm:digest', label: 'Confirm and proceed', replyAliases: ['yes', 'ok'] },
        { id: 'cancel:digest', label: 'Cancel', replyAliases: ['no'] }
      ],
      freeTextOption: { id: 'revise:digest', label: 'Correct the proposal', suppressLockNotice: true },
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);
    const delivered = transport.sentMessages.map((message) => JSON.stringify(message.payload)).join('\n');
    expect(delivered).toContain('To change something, just write what should change.');
    expect(delivered).not.toContain('Your first valid choice is final');

    const sentBefore = transport.sentMessages.length;
    const correction = await fixture.manager.observePlainReply({
      chatId: 'owner@c.us', voterWid: 'owner@c.us', body: 'a pergunta deve ser sobre o gato do Diogo', transport
    });
    expect(correction).toMatchObject({ handled: true, locked: true,
      lock: { selectedOptions: [{ id: 'revise:digest', label: 'a pergunta deve ser sobre o gato do Diogo', isFreeText: true }] } });
    // The prompt owner answers; the manager does not echo the correction as a choice.
    expect(transport.sentMessages).toHaveLength(sentBefore);
  });

  it('accepts reply aliases and answers invalid numbers in the voter language', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();
    await fixture.manager.prompt({
      purpose: 'official.nl-assistant.task.confirm.v1',
      subjectType: 'AssistantTask',
      subjectId: 'workflow-1',
      question: 'Posso avançar?',
      options: [
        { id: 'confirm:digest', label: 'Confirmar e avançar', replyAliases: ['sim', 'ok'] },
        { id: 'cancel:digest', label: 'Cancelar', replyAliases: ['não'] }
      ],
      freeTextOption: { id: 'revise:digest', label: 'Corrigir', suppressLockNotice: true },
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);
    // Without a prompt or subject language, the voter's own locale applies.
    const portuguese: TranslateFn = (key) => `pt:${key}`;
    const resolveT = vi.fn(async () => portuguese);
    await expect(fixture.manager.observePlainReply({ chatId: 'owner@c.us', voterWid: 'owner@c.us', body: '7', transport, resolveT }))
      .resolves.toEqual({ handled: true, locked: false, reason: 'invalid_selection' });
    expect(resolveT).toHaveBeenCalledOnce();
    expect(JSON.stringify(transport.sentMessages.at(-1)?.payload)).toContain('pt:core.flow.choice');
    await expect(fixture.manager.observePlainReply({ chatId: 'owner@c.us', voterWid: 'owner@c.us', body: 'Sim', transport }))
      .resolves.toMatchObject({ handled: true, locked: true, lock: { selectedOptions: [{ id: 'confirm:digest' }] } });
  });

  it('answers an invalid reply in the assistant task language, not the voter default', async () => {
    const portuguese: TranslateFn = (key) => `pt:${key}`;
    const subject = vi.fn(async (prompt: { subjectType: string | null; subjectId: string | null }) =>
      prompt.subjectType === 'AssistantTask' && prompt.subjectId === 'workflow-1' ? portuguese : undefined);
    const fixture = createFlowPromptFixture(undefined, undefined, undefined, subject);
    const transport = new MockTransportAdapter();
    await fixture.manager.prompt({
      purpose: 'official.nl-assistant.task.confirm.v1', subjectType: 'AssistantTask', subjectId: 'workflow-1',
      question: 'Posso avançar?', options: [{ id: 'confirm:d', label: 'Confirmar' }, { id: 'cancel:d', label: 'Cancelar' }],
      freeTextOption: { id: 'revise:d', label: 'Corrigir', suppressLockNotice: true },
      recipientWids: ['owner@c.us'], eligibleVoterIdentityIds: ['identity:owner@c.us'], selectionRule: PollSelectionRule.SINGLE
    }, transport);
    const english: TranslateFn = (key) => `en:${key}`;
    await expect(fixture.manager.observePlainReply({ chatId: 'owner@c.us', voterWid: 'owner@c.us', body: '7', transport,
      resolveT: async () => english })).resolves.toEqual({ handled: true, locked: false, reason: 'invalid_selection' });
    const feedback = JSON.stringify(transport.sentMessages.at(-1)?.payload);
    expect(feedback).toContain('pt:core.flow.choice');
    expect(feedback).not.toContain('en:');
  });

  it('rejects an unknown label with actionable guidance for strict choice prompts', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    await expect(fixture.manager.observeQuotedReply({
      quotedMessageId: mockMessageId('owner@c.us', 'mock-poll-1'),
      voterWid: 'owner@c.us',
      body: 'Cascais',
      transport
    })).resolves.toEqual({ handled: true, locked: false, reason: 'invalid_selection' });
    expect(transport.sentMessages.at(-1)).toMatchObject({
      kind: 'text',
      payload: {
        text: 'I did not recognize that choice.\n\nVote for one option in the poll above. Your first valid choice is final. You can also reply with the option number.',
        options: { quotedMessageId: mockMessageId('owner@c.us', 'mock-poll-1') }
      }
    });
    expect(fixture.messages.at(-1)).toMatchObject({
      flowPromptId: 'flow-prompt-1',
      pollWaMsgId: mockMessageId('owner@c.us', 'mock-text-2'),
      messageKind: 'text'
    });

    await expect(fixture.manager.observeQuotedReply({
      quotedMessageId: mockMessageId('owner@c.us', 'mock-text-2'),
      voterWid: 'owner@c.us',
      body: '2',
      transport
    })).resolves.toMatchObject({
      handled: true,
      locked: true,
      lock: {
        selectedOptions: [{ id: 'o2', label: 'Option 2', number: 2 }]
      }
    });
  });

  it('accepts an exact option label before the free-text fallback', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    await fixture.manager.prompt({
      purpose: 'test.location',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: [
        { id: 'confirm', label: 'Use Sintra' },
        { id: 'search', label: 'Search another place' }
      ],
      freeTextOption: { id: 'location-query' },
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    expect(transport.sentMessages.map(message => message.kind)).toEqual(['poll', 'text']);
    expect(transport.sentMessages[1]?.payload).toMatchObject({ text: 'You can also type another answer.' });

    const result = await fixture.manager.observePlainReply({
      chatId: 'owner@c.us',
      voterWid: 'owner@c.us',
      body: '  SEARCH   ANOTHER PLACE ',
      transport
    });

    expect(result).toMatchObject({
      handled: true,
      locked: true,
      lock: {
        selectedOptions: [{ id: 'search', label: 'Search another place', number: 2 }]
      }
    });
  });

  it('localizes locked choice announcements through the prompt translator', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us', 'identity:other@c.us'],
      selectionRule: PollSelectionRule.SINGLE,
      t: (key, params) => key === 'core.flow.choiceLocked'
        ? `${params?.voter} escolheu ${params?.choices}.`
        : key
    }, transport);

    const quotedMessageId = mockMessageId('owner@c.us', 'mock-poll-1');
    const result = await fixture.manager.observeQuotedReply({
      quotedMessageId,
      voterWid: 'owner@c.us',
      body: '2',
      transport
    });

    expect(result).toMatchObject({
      handled: true,
      locked: true
    });
    expect(transport.sentMessages.at(-1)).toMatchObject({
      chatId: 'owner@c.us',
      kind: 'text',
      payload: {
        text: 'owner@c.us escolheu Option 2.',
        options: { quotedMessageId }
      }
    });
  });

  it('prefers the persisted flow-session translator over a cached definition translator', async () => {
    const fixture = createFlowPromptFixture(undefined, undefined, async (flowSessionId) => {
      expect(flowSessionId).toBe('flow-session-1');
      return ((key, params) => key === 'core.flow.choiceLocked'
        ? `${params?.voter} escolheu ${params?.choices}.`
        : key) satisfies TranslateFn;
    });
    const transport = new MockTransportAdapter();

    await fixture.manager.prompt({
      purpose: 'test.decision',
      flowSessionId: 'flow-session-1',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us', 'identity:other@c.us'],
      selectionRule: PollSelectionRule.SINGLE,
      t: (key, params) => key === 'core.flow.choiceLocked'
        ? `${params?.voter} chose ${params?.choices}.`
        : key
    }, transport);

    const quotedMessageId = mockMessageId('owner@c.us', 'mock-poll-1');
    await fixture.manager.observeQuotedReply({
      quotedMessageId,
      voterWid: 'owner@c.us',
      body: '2',
      transport
    });

    expect(transport.sentMessages.at(-1)).toMatchObject({
      payload: { text: 'owner@c.us escolheu Option 2.' }
    });
  });

  it('sends long prompts as text and uses the down-arrow title for the first poll title', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();
    const longQuestion = 'Q'.repeat(WHATSAPP_POLL_MAX_TITLE_CODEPOINTS + 1);

    const prompt = await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: longQuestion,
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    expect(prompt.messageIds).toEqual([
      mockMessageId('owner@c.us', 'mock-text-1'),
      mockMessageId('owner@c.us', 'mock-poll-2')
    ]);
    expect(transport.sentMessages).toMatchObject([
      {
        chatId: 'owner@c.us',
        kind: 'text',
        payload: { text: longQuestion }
      },
      {
        chatId: 'owner@c.us',
        kind: 'poll',
        payload: {
          question: '⬇️',
          options: ['1) Option 1', '2) Option 2']
        }
      }
    ]);
    expect(fixture.auditRecords.at(-1)?.metadataJson).toMatchObject({
      presentationDecisions: [{
        recipientWid: 'owner@c.us',
        mode: 'text_then_poll',
        reason: 'title_too_long'
      }]
    });
  });

  it('sends long entries as a numbered text message that can receive quoted replies', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();
    const longLabel = 'A'.repeat(WHATSAPP_POLL_MAX_OPTION_CODEPOINTS + 1);

    const prompt = await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: [
        { id: 'long', label: longLabel },
        { id: 'short', label: 'Short option' }
      ],
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us', 'identity:other@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    const questionMessageId = mockMessageId('owner@c.us', 'mock-text-1');
    const entriesMessageId = mockMessageId('owner@c.us', 'mock-text-2');
    expect(prompt.messageIds).toEqual([questionMessageId, entriesMessageId]);
    expect(transport.sentMessages).toMatchObject([
      {
        chatId: 'owner@c.us',
        kind: 'text',
        payload: { text: 'Choose one' }
      },
      {
        chatId: 'owner@c.us',
        kind: 'text',
        payload: { text: `*1*) ${longLabel}\n*2*) Short option\n\nSend one number, for example 2.` }
      }
    ]);
    expect(fixture.messages).toMatchObject([
      {
        chatId: 'owner@c.us',
        pollWaMsgId: questionMessageId,
        messageKind: 'text'
      },
      {
        chatId: 'owner@c.us',
        pollWaMsgId: entriesMessageId,
        messageKind: 'text'
      }
    ]);
    expect(fixture.auditRecords.at(-1)?.metadataJson).toMatchObject({
      presentationDecisions: [{
        recipientWid: 'owner@c.us',
        mode: 'text',
        reason: 'options_too_long'
      }]
    });

    const result = await fixture.manager.observeQuotedReply({
      quotedMessageId: entriesMessageId,
      voterWid: 'owner@c.us',
      body: '2',
      transport
    });

    expect(result).toMatchObject({
      handled: true,
      locked: true,
      lock: {
        selectedOptions: [{ id: 'short', label: 'Short option', number: 2 }]
      }
    });
    expect(transport.sentMessages.at(-1)).toMatchObject({
      chatId: 'owner@c.us',
      kind: 'text',
      payload: {
        options: { quotedMessageId: questionMessageId }
      }
    });
  });

  it('uses numbered text instead of native polls when fewer than two visible options are available', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    const prompt = await fixture.manager.prompt({
      purpose: 'test.location',
      subjectId: 'subject-1',
      question: 'Is this the place?',
      options: [{ id: '0', label: 'Sintra, Lisbon, Portugal' }],
      freeTextOption: { id: 'location-query' },
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    const questionMessageId = mockMessageId('owner@c.us', 'mock-text-1');
    const entriesMessageId = mockMessageId('owner@c.us', 'mock-text-2');
    expect(prompt.messageIds).toEqual([questionMessageId, entriesMessageId]);
    expect(transport.sentMessages).toMatchObject([
      {
        chatId: 'owner@c.us',
        kind: 'text',
        payload: { text: 'Is this the place?' }
      },
      {
        chatId: 'owner@c.us',
        kind: 'text',
        payload: { text: '*1*) Sintra, Lisbon, Portugal\n\nSend one number, or type another answer.' }
      }
    ]);
    expect(fixture.auditRecords.at(-1)?.metadataJson).toMatchObject({
      presentationDecisions: [{
        recipientWid: 'owner@c.us',
        mode: 'text',
        reason: 'not_enough_poll_options'
      }]
    });
  });

  it('registers a combined one-message text choice and can suppress the lock notice', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    const prompt = await fixture.manager.prompt({
      purpose: 'core.help.navigation',
      subjectId: 'help-subject',
      question: 'Help\nFeatures available here:',
      options: [
        { id: 'assistant', label: 'Assistant', description: 'Ask a question.' },
        { id: 'events', label: 'Community events', description: 'Plan an event.' },
        ...Array.from({ length: 8 }, (_, i) => ({ id: `feature-${i + 3}`, label: `Feature ${i + 3}` }))
      ],
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE,
      presentation: 'text',
      combineTextEntries: true,
      announceLock: false
    }, transport);

    expect(prompt.messageIds).toEqual([mockMessageId('owner@c.us', 'mock-text-1')]);
    expect(transport.sentMessages).toMatchObject([{
      chatId: 'owner@c.us',
      kind: 'text',
      payload: {
        text: [
          'Help\nFeatures available here:',
          '*1. Assistant*\nAsk a question.',
          '*2. Community events*\nPlan an event.',
          ...Array.from({ length: 8 }, (_, i) => `*${i + 3}. Feature ${i + 3}*`),
          'Send one number, for example 2.'
        ].join('\n\n')
      }
    }]);
    expect(fixture.messages).toMatchObject([{
      pollWaMsgId: prompt.messageIds[0],
      messageKind: 'text'
    }]);

    const result = await fixture.manager.observeQuotedReply({
      quotedMessageId: prompt.messageIds[0]!,
      voterWid: 'owner@c.us',
      body: '10',
      transport
    });

    expect(result).toMatchObject({
      handled: true,
      locked: true,
      lock: {
        selectedOptions: [{ id: 'feature-10', label: 'Feature 10', number: 10 }]
      }
    });
    expect(transport.sentMessages).toHaveLength(1);
  });

  it('sends plain poll titles with descriptions and resolves a name-only vote', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();
    const prompt = await fixture.manager.prompt({
      purpose: 'test.described-options',
      question: 'Choose',
      options: [
        { id: 'first', label: 'Archive — group', description: 'Read history.' },
        { id: 'second', label: 'Archive — group', description: 'Search photos.' }
      ],
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us']
    }, transport);
    expect(transport.sentMessages[0]?.payload).toMatchObject({
      options: ['1) Archive — group — Read history.', '2) Archive — group — Search photos.']
    });
    const vote = pollVote(prompt.messageIds[0]!, 'owner@c.us', 'Archive — group — Search photos.', 2);
    const result = await fixture.manager.observeVote({ ...vote, selectedOptionNumbers: [] }, transport);
    expect(result).toMatchObject({ locked: true, lock: { selectedOptions: [{ id: 'second', number: 2 }] } });
  });

  it('does not consume a runtime-bound plain reply owned by another account runtime', async () => {
    const fixture = createFlowPromptFixture(undefined, 'runtime-1');
    await fixture.manager.prompt({
      purpose: 'core.help.navigation',
      subjectType: runtimeBoundPromptSubjectType({
        runtimeBindingId: 'runtime-2',
        subjectType: 'HelpNavigation',
        reconciliation: 'local'
      }),
      subjectId: 'runtime-2-help',
      question: 'Help',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, new MockTransportAdapter());

    await expect(fixture.manager.observePlainReply({
      chatId: 'owner@c.us',
      voterWid: 'owner@c.us',
      body: '1'
    })).resolves.toEqual({ handled: false });
    expect(fixture.flowPrompts[0]?.status).toBe(FlowPromptStatus.OPEN);
  });

  it('uses a single text message for free-text-only prompts', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    const prompt = await fixture.manager.prompt({
      purpose: 'test.location.retry',
      subjectId: 'subject-1',
      question: 'Nothing found. Try another location.',
      options: [],
      freeTextOption: { id: 'location-query', label: 'Another location' },
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    const questionMessageId = mockMessageId('owner@c.us', 'mock-text-1');
    expect(prompt.messageIds).toEqual([questionMessageId]);
    expect(transport.sentMessages).toMatchObject([
      {
        chatId: 'owner@c.us',
        kind: 'text',
        payload: { text: 'Nothing found. Try another location.\n\nType your answer.' }
      }
    ]);

    const result = await fixture.manager.observePlainReply({
      chatId: 'owner@c.us',
      voterWid: 'owner@c.us',
      body: 'Cascais',
      transport
    });

    expect(result).toMatchObject({
      handled: true,
      locked: true,
      lock: {
        selectedOptions: [{
          id: 'location-query',
          label: 'Cascais',
          number: 0,
          isFreeText: true
        }]
      }
    });
  });

  it('accepts quoted replies to a separately sent question message', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();
    const longLabel = 'A'.repeat(WHATSAPP_POLL_MAX_OPTION_CODEPOINTS + 1);

    await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: [
        { id: 'long', label: longLabel },
        { id: 'short', label: 'Short option' }
      ],
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    const result = await fixture.manager.observeQuotedReply({
      quotedMessageId: mockMessageId('owner@c.us', 'mock-text-1'),
      voterWid: 'owner@c.us',
      body: '2',
      transport
    });

    expect(result).toMatchObject({
      handled: true,
      locked: true,
      lock: {
        selectedOptions: [{ id: 'short', label: 'Short option', number: 2 }]
      }
    });
  });

  it('uses polls for flow prompts sent to the current WhatsApp session', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter('owner@c.us');

    const prompt = await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    expect(prompt.messageIds).toEqual([
      mockMessageId('owner@c.us', 'mock-poll-1')
    ]);
    expect(transport.sentMessages).toMatchObject([
      {
        chatId: 'owner@c.us',
        kind: 'poll',
        payload: {
          question: 'Choose one',
          options: ['1) Option 1', '2) Option 2']
        }
      }
    ]);
    expect(fixture.auditRecords.at(-1)?.metadataJson).toMatchObject({
      presentationDecisions: [{
        recipientWid: 'owner@c.us',
        mode: 'poll',
        reason: 'private_preferred'
      }]
    });
  });

  it('uses numbered text for a group even when only one voter is eligible', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    const prompt = await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['group@g.us'],
      questionSendOptions: { quotedMessageId: 'source-command-1' },
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    const questionMessageId = mockMessageId('group@g.us', 'mock-text-1');
    const entriesMessageId = mockMessageId('group@g.us', 'mock-text-2');
    expect(prompt.messageIds).toEqual([questionMessageId, entriesMessageId]);
    expect(transport.sentMessages).toMatchObject([
      {
        chatId: 'group@g.us',
        kind: 'text',
        payload: {
          text: 'Choose one',
          options: { quotedMessageId: 'source-command-1' }
        }
      },
      {
        chatId: 'group@g.us',
        kind: 'text',
        payload: { text: '*1*) Option 1\n*2*) Option 2\n\nReply to this message with one number, for example 2.' }
      }
    ]);
    expect(fixture.messages).toMatchObject([
      {
        chatId: 'group@g.us',
        pollWaMsgId: questionMessageId,
        messageKind: 'text'
      },
      {
        chatId: 'group@g.us',
        pollWaMsgId: entriesMessageId,
        messageKind: 'text'
      }
    ]);
    expect(fixture.auditRecords.at(-1)?.metadataJson).toMatchObject({
      presentationDecisions: [{
        recipientWid: 'group@g.us',
        mode: 'text',
        reason: 'group_chat'
      }]
    });

    await expect(fixture.manager.observeQuotedReply({
      quotedMessageId: entriesMessageId,
      voterWid: 'participant@c.us',
      body: '1',
      transport
    })).resolves.toEqual({
      handled: true,
      locked: false,
      reason: 'ineligible_voter'
    });

    await expect(fixture.manager.observeQuotedReply({
      quotedMessageId: entriesMessageId,
      voterWid: 'owner@c.us',
      body: '1',
      transport
    })).resolves.toMatchObject({ handled: true, locked: true });
    expect(transport.sentMessages.at(-1)).toMatchObject({
      chatId: 'group@g.us',
      payload: { text: 'owner@c.us chose Option 1.', options: { quotedMessageId: questionMessageId } }
    });
  });

  it('prefers private polls even when a group fallback is available', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    const prompt = await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      questionSendOptions: { idempotencyKey: 'prompt-with-fallback' },
      privateDeliveryFallback: {
        chatId: 'group@g.us',
        mentionedWids: ['owner@c.us']
      },
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    expect(prompt).toMatchObject({
      messageIds: [
        mockMessageId('owner@c.us', 'mock-poll-1')
      ],
      hasPollMessages: true,
      deliveryCompletedNow: true
    });
    expect(prompt.privateDeliveryFallback).toBeUndefined();
    expect(transport.sentMessages).toMatchObject([
      {
        chatId: 'owner@c.us',
        kind: 'poll',
        payload: {
          question: 'Choose one',
          options: ['1) Option 1', '2) Option 2'],
          config: {
            idempotencyKey: expect.any(String),
            requiredRemoteChatId: 'owner@c.us'
          }
        }
      }
    ]);
    expect(fixture.flowPrompts[0]).toMatchObject({
      status: FlowPromptStatus.OPEN,
      deliveryRoute: 'primary',
      deliveryLastOutcome: 'accepted'
    });
    expect(fixture.auditRecords.at(-1)?.metadataJson).toMatchObject({
      presentationDecisions: [{
        recipientWid: 'owner@c.us',
        mode: 'poll',
        reason: 'private_preferred'
      }]
    });
  });

  it('switches to the group fallback only for a definitely-unsent private-address failure with zero primary receipts', async () => {
    const fixture = createFlowPromptFixture();
    class UnaddressablePrivateTransport extends MockTransportAdapter {
      override async sendPoll(..._args: Parameters<MockTransportAdapter['sendPoll']>): Promise<never> {
        throw new TransportDeliveryError(
          'private address is unavailable',
          'not_sent',
          'private_address_unavailable'
        );
      }
    }
    const transport = new UnaddressablePrivateTransport();

    const prompt = await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      questionSendOptions: { idempotencyKey: 'definite-private-failure' },
      privateDeliveryFallback: {
        chatId: 'group@g.us',
        mentionedWids: ['owner@c.us']
      },
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    expect(prompt).toMatchObject({
      messageIds: [mockMessageId('group@g.us', 'mock-text-1')],
      hasPollMessages: false,
      deliveryCompletedNow: true,
      privateDeliveryFallback: {
        chatId: 'group@g.us',
        mentionedWids: ['owner@c.us'],
        reason: 'private address is unavailable'
      }
    });
    expect(transport.sentMessages).toMatchObject([{
      chatId: 'group@g.us',
      kind: 'text',
      payload: {
        text: '@owner Choose one\n\n*1*) Option 1\n*2*) Option 2\n\nReply to this message with one number, for example 2.',
        options: {
          mentionedWids: ['owner@c.us'],
          requiredRemoteChatId: 'group@g.us',
          waitForServerAck: true
        }
      }
    }]);
    expect(fixture.messages).toMatchObject([{
      flowPromptId: prompt.flowPromptId,
      chatId: 'group@g.us',
      messageKind: 'text',
      deliveryPartKey: 'definite-private-failure|fallback|0|combined'
    }]);
    expect(fixture.flowPrompts[0]).toMatchObject({
      status: FlowPromptStatus.OPEN,
      deliveryRoute: 'fallback',
      deliveryLastOutcome: 'accepted'
    });
  });

  it('never switches to a group fallback when private delivery outcome is unknown', async () => {
    const fixture = createFlowPromptFixture();
    class AmbiguousPrivateTransport extends MockTransportAdapter {
      override async sendPoll(..._args: Parameters<MockTransportAdapter['sendPoll']>): Promise<never> {
        throw new TransportDeliveryError(
          'delivery outcome is ambiguous',
          'unknown',
          'delivery_unknown'
        );
      }
    }
    const transport = new AmbiguousPrivateTransport();

    await expect(fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      questionSendOptions: { idempotencyKey: 'ambiguous-private-failure' },
      privateDeliveryFallback: {
        chatId: 'group@g.us',
        mentionedWids: ['owner@c.us']
      },
      selectionRule: PollSelectionRule.SINGLE
    }, transport)).rejects.toThrow('delivery outcome is ambiguous');

    expect(transport.sentMessages).toEqual([]);
    expect(fixture.messages).toEqual([]);
    expect(fixture.flowPrompts[0]).toMatchObject({
      status: FlowPromptStatus.PENDING_DELIVERY,
      deliveryRoute: 'primary',
      deliveryLastOutcome: 'unknown',
      deliveryLastError: 'delivery outcome is ambiguous'
    });
  });

  it('resumes only missing primary parts with the immutable plan after a partial multipart failure', async () => {
    const fixture = createFlowPromptFixture();
    class FailSecondPrimaryPartOnceTransport extends MockTransportAdapter {
      private attempt = 0;

      override async sendPoll(...args: Parameters<MockTransportAdapter['sendPoll']>) {
        this.attempt += 1;
        if (this.attempt === 2) {
          throw new TransportDeliveryError(
            'private address failed after one receipt',
            'not_sent',
            'private_address_unavailable'
          );
        }
        return super.sendPoll(...args);
      }
    }
    const transport = new FailSecondPrimaryPartOnceTransport();
    const input = {
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose options',
      options: numberedOptions(12),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      questionSendOptions: { idempotencyKey: 'partial-primary-delivery' },
      privateDeliveryFallback: {
        chatId: 'group@g.us',
        mentionedWids: ['owner@c.us']
      },
      selectionRule: PollSelectionRule.SINGLE,
      maxOptionsPerPoll: 5
    };

    await expect(fixture.manager.prompt(input, transport))
      .rejects.toThrow('private address failed after one receipt');

    const persistedPlan = structuredClone(fixture.flowPrompts[0]?.deliveryPlanJson);
    expect(fixture.flowPrompts[0]).toMatchObject({
      status: FlowPromptStatus.PENDING_DELIVERY,
      deliveryRoute: 'primary',
      deliveryLastOutcome: 'not_sent'
    });
    expect(fixture.messages).toMatchObject([{
      deliveryPartKey: 'partial-primary-delivery|primary|0|poll:0',
      pollWaMsgId: mockMessageId('owner@c.us', 'mock-poll-1')
    }]);

    const recovered = await fixture.manager.prompt(input, transport);

    expect(recovered).toMatchObject({
      messageIds: [
        mockMessageId('owner@c.us', 'mock-poll-1'),
        mockMessageId('owner@c.us', 'mock-poll-2'),
        mockMessageId('owner@c.us', 'mock-poll-3'),
        mockMessageId('owner@c.us', 'mock-text-4')
      ],
      hasPollMessages: true,
      deliveryCompletedNow: true
    });
    expect(recovered.privateDeliveryFallback).toBeUndefined();
    expect(fixture.flowPrompts).toHaveLength(1);
    expect(fixture.flowPrompts[0]?.deliveryPlanJson).toEqual(persistedPlan);
    expect(fixture.flowPrompts[0]).toMatchObject({
      status: FlowPromptStatus.OPEN,
      deliveryRoute: 'primary',
      deliveryLastOutcome: 'accepted'
    });
    expect(fixture.messages.map((message) => message.deliveryPartKey)).toEqual([
      'partial-primary-delivery|primary|0|poll:0',
      'partial-primary-delivery|primary|0|poll:1',
      'partial-primary-delivery|primary|0|poll:2',
      'partial-primary-delivery|primary|0|instruction'
    ]);
    expect(transport.sentMessages).toMatchObject([
      {
        kind: 'poll',
        payload: {
          question: 'Choose options',
          options: ['1) Option 1', '2) Option 2', '3) Option 3', '4) Option 4', '5) Option 5'],
          config: { allowMultipleAnswers: false }
        }
      },
      {
        kind: 'poll',
        payload: {
          question: '⬇️',
          options: ['6) Option 6', '7) Option 7', '8) Option 8', '9) Option 9', '10) Option 10'],
          config: { allowMultipleAnswers: false }
        }
      },
      {
        kind: 'poll',
        payload: {
          question: '⬇️',
          options: ['11) Option 11', '12) Option 12'],
          config: { allowMultipleAnswers: false }
        }
      },
      {
        kind: 'text',
        payload: {
          text: 'There are more options in the other polls.'
        }
      }
    ]);
    expect(transport.sentMessages.every((message) => message.chatId === 'owner@c.us')).toBe(true);
    expect(transport.sentMessages.filter((message) => message.kind === 'poll').map((message: any) => message.payload.config.idempotencyKey)).toEqual([
      expect.any(String),
      expect.any(String),
      expect.any(String)
    ]);
  });

  it('delivers an immutable preface before the prompt, resumes only the prompt, and anchors lock replies to the question', async () => {
    const fixture = createFlowPromptFixture();
    class FailFirstPollOnceTransport extends MockTransportAdapter {
      private failed = false;

      override async sendPoll(...args: Parameters<MockTransportAdapter['sendPoll']>) {
        if (!this.failed) {
          this.failed = true;
          throw new TransportDeliveryError(
            'poll unavailable after preface receipt',
            'not_sent',
            'http_client_rejected'
          );
        }
        return super.sendPoll(...args);
      }
    }
    const transport = new FailFirstPollOnceTransport();
    const input = {
      purpose: 'test.prefaced-decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      prefaceText: 'Your suggested group was declined.',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us', 'identity:other@c.us'],
      questionSendOptions: { idempotencyKey: 'prefaced-delivery' },
      selectionRule: PollSelectionRule.SINGLE
    };

    await expect(fixture.manager.prompt(input, transport))
      .rejects.toThrow('poll unavailable after preface receipt');

    expect(transport.sentMessages).toMatchObject([{
      kind: 'text',
      payload: {
        text: 'Your suggested group was declined.',
        options: { idempotencyKey: 'prefaced-delivery:primary:preface' }
      }
    }]);
    const persistedPlan = structuredClone(fixture.flowPrompts[0]?.deliveryPlanJson);
    expect(persistedPlan).toMatchObject({
      primaryParts: [
        expect.objectContaining({ messageKind: 'text', questionAnchor: false }),
        expect.objectContaining({ messageKind: 'poll', questionAnchor: true })
      ]
    });

    const recovered = await fixture.manager.prompt({
      ...input,
      prefaceText: 'A later config value must not replace the durable plan.'
    }, transport);

    const questionMessageId = mockMessageId('owner@c.us', 'mock-poll-2');
    expect(recovered.messageIds).toEqual([
      mockMessageId('owner@c.us', 'mock-text-1'),
      questionMessageId
    ]);
    expect(fixture.flowPrompts[0]?.deliveryPlanJson).toEqual(persistedPlan);
    expect(transport.sentMessages.map((message) => message.kind)).toEqual(['text', 'poll']);
    expect(transport.sentMessages).not.toContainEqual(expect.objectContaining({
      payload: expect.objectContaining({
        text: 'A later config value must not replace the durable plan.'
      })
    }));

    await fixture.manager.observeQuotedReply({
      quotedMessageId: questionMessageId,
      voterWid: 'owner@c.us',
      body: '1',
      transport
    });
    expect(transport.sentMessages.at(-1)).toMatchObject({
      kind: 'text',
      payload: { options: { quotedMessageId: questionMessageId } }
    });
  });

  it('replays a preface with the same transport key when acceptance preceded a lost receipt', async () => {
    const fixture = createFlowPromptFixture();
    class LoseFirstPrefaceReceiptTransport extends MockTransportAdapter {
      private lost = false;

      override async sendText(...args: Parameters<MockTransportAdapter['sendText']>) {
        const sent = await super.sendText(...args);
        if (!this.lost) {
          this.lost = true;
          throw new TransportDeliveryError(
            'connection closed after provider acceptance',
            'unknown',
            'delivery_unknown'
          );
        }
        return sent;
      }
    }
    const transport = new LoseFirstPrefaceReceiptTransport();
    const input = {
      purpose: 'test.ambiguous-preface',
      subjectId: 'subject-1',
      question: 'Choose one',
      prefaceText: 'Context before the question.',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      questionSendOptions: { idempotencyKey: 'ambiguous-preface' },
      selectionRule: PollSelectionRule.SINGLE
    };

    await expect(fixture.manager.prompt(input, transport))
      .rejects.toThrow('connection closed after provider acceptance');
    await expect(fixture.manager.prompt(input, transport)).resolves.toMatchObject({
      hasPollMessages: true,
      deliveryCompletedNow: true
    });

    const prefaceAttempts = transport.sentMessages.filter((message) => (
      message.kind === 'text'
      && (message.payload as { text: string }).text === 'Context before the question.'
    ));
    expect(prefaceAttempts).toHaveLength(2);
    expect(prefaceAttempts.map((message: any) => message.payload.options.idempotencyKey))
      .toEqual([
        'ambiguous-preface:primary:preface',
        'ambiguous-preface:primary:preface'
      ]);
  });

  it('reuses a completed prompt plan and receipts without sending again', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();
    const input = {
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      questionSendOptions: { idempotencyKey: 'completed-delivery' },
      selectionRule: PollSelectionRule.SINGLE
    };

    const initial = await fixture.manager.prompt(input, transport);
    const persistedPlan = structuredClone(fixture.flowPrompts[0]?.deliveryPlanJson);
    const recovered = await fixture.manager.prompt(input, transport);

    expect(initial.deliveryCompletedNow).toBe(true);
    expect(recovered).toMatchObject({
      flowPromptId: initial.flowPromptId,
      messageIds: initial.messageIds,
      hasPollMessages: true,
      deliveryCompletedNow: false
    });
    expect(fixture.flowPrompts).toHaveLength(1);
    expect(fixture.messages).toHaveLength(1);
    expect(fixture.flowPrompts[0]?.deliveryPlanJson).toEqual(persistedPlan);
    expect(transport.sentMessages).toHaveLength(1);
    expect(fixture.auditRecords).toHaveLength(1);
  });

  it('uses the authoritative identity service for from-me private flow replies', async () => {
    const fixture = createFlowPromptFixture();
    fixture.identityAddresses.set('owner-device@lid', ['owner-device@lid', 'owner@c.us']);
    const transport = new MockTransportAdapter('owner@c.us');

    await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    const result = await fixture.manager.observePlainReply({
      chatId: 'owner-device@lid',
      voterWid: 'owner-device@lid',
      body: '1',
      fromMe: true,
      transport
    });

    expect(result).toMatchObject({
      handled: true,
      locked: true,
      lock: {
        voterWid: 'owner@c.us',
        selectedOptions: [{ id: 'o1', label: 'Option 1', number: 1 }]
      }
    });
  });

  it('uses the authoritative identity service for quoted from-me eligibility checks', async () => {
    const fixture = createFlowPromptFixture();
    fixture.identityAddresses.set('owner-device@lid', ['owner-device@lid', 'owner@c.us']);
    const transport = new MockTransportAdapter('owner@c.us');

    await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    const result = await fixture.manager.observeQuotedReply({
      quotedMessageId: mockMessageId('owner-device@lid', 'mock-poll-1'),
      voterWid: 'owner-device@lid',
      body: '1',
      fromMe: true,
      transport
    });

    expect(result).toMatchObject({
      handled: true,
      locked: true,
      lock: {
        voterWid: 'owner@c.us',
        selectedOptions: [{ id: 'o1', label: 'Option 1', number: 1 }]
      }
    });
  });

  it('uses the authoritative identity service for from-me poll voters', async () => {
    const fixture = createFlowPromptFixture();
    fixture.identityAddresses.set('owner-device@lid', ['owner-device@lid', 'owner@c.us']);
    const transport = new MockTransportAdapter('owner@c.us');

    await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    const result = await fixture.manager.observeVote({
      ...pollVote(mockMessageId('owner-device@lid', 'mock-poll-1'), 'owner-device@lid', '2) Option 2', 2),
      fromMe: true
    }, transport);

    expect(result).toMatchObject({
      handled: true,
      locked: true,
      lock: {
        voterWid: 'owner@c.us',
        selectedOptions: [{ id: 'o2', label: 'Option 2', number: 2 }]
      }
    });
  });

  it('uses authoritative identity aliases before flow-prompt eligibility checks', async () => {
    const fixture = createFlowPromptFixture();
    fixture.identityAddresses.set('owner-device@lid', ['owner-device@lid', 'owner@c.us']);
    const transport = new MockTransportAdapter('bot@mock');

    await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    const result = await fixture.manager.observeVote(
      pollVote(mockMessageId('owner-device@lid', 'mock-poll-1'), 'owner-device@lid', '1) Option 1', 1),
      transport
    );

    expect(result).toMatchObject({
      handled: true,
      locked: true,
      lock: {
        voterWid: 'owner@c.us',
        selectedOptions: [{ id: 'o1', label: 'Option 1', number: 1 }]
      }
    });
  });

  it('accepts canonical poll voters for device-scoped LID eligibility', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: [
        { id: 'scope-a', label: 'Testing community' },
        { id: 'scope-b', label: 'Topo & Maré' }
      ],
      recipientWids: ['118000720031768@lid'],
      eligibleVoterIdentityIds: ['identity:118000720031768@lid'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    const result = await fixture.manager.observeVote(
      pollVote(
        mockMessageId('118000720031768@lid', 'mock-poll-1'),
        '118000720031768@lid',
        '2) Topo & Maré',
        2
      ),
      transport
    );

    expect(result).toMatchObject({
      handled: true,
      locked: true,
      lock: {
        voterWid: '118000720031768@lid',
        selectedOptions: [{ id: 'scope-b', label: 'Topo & Maré', number: 2 }]
      }
    });
  });

  it('rejects multiple choices for a single-choice flow prompt', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(3),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    const result = await fixture.manager.observeQuotedReply({
      quotedMessageId: mockMessageId('owner@c.us', 'mock-poll-1'),
      voterWid: 'owner@c.us',
      body: '1 / 2',
      transport
    });

    expect(result).toEqual({ handled: true, locked: false, reason: 'invalid_selection' });
    expect(fixture.flowPrompts[0]?.status).toBe(FlowPromptStatus.OPEN);
  });

  it('can reconcile missed WhatsApp poll vote events from transport readback', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    const prompt = await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(3),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);
    await transport.injectPollVote(pollVote(prompt.messageIds[0] ?? '', 'owner@c.us', '2) Option 2', 2));

    const results = await fixture.manager.reconcile(prompt.flowPromptId, transport);

    expect(results).toMatchObject([
      {
        handled: true,
        locked: true,
        lock: {
          selectedOptions: [{ id: 'o2', label: 'Option 2', number: 2 }]
        }
      }
    ]);
  });

  it('rebuilds and acknowledges a persisted lock for durable continuation dispatch', async () => {
    const subjectType = runtimeBoundPromptSubjectType({
      runtimeBindingId: 'runtime-1',
      subjectType: 'HelpNavigation',
      reconciliation: 'local'
    });
    const fixture = createFlowPromptFixture(undefined, 'runtime-1');
    const transport = new MockTransportAdapter();
    const prompt = await fixture.manager.prompt({
      purpose: 'core.help.navigation',
      subjectType,
      subjectId: 'help-subject',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);
    await fixture.manager.observeQuotedReply({
      quotedMessageId: prompt.messageIds[0] ?? '',
      voterWid: 'owner@c.us',
      body: '2',
      transport
    });

    await expect(fixture.manager.listLockedPromptLocks({
      purpose: 'core.help.navigation',
      subjectType
    })).resolves.toMatchObject([{
      flowPromptId: prompt.flowPromptId,
      purpose: 'core.help.navigation',
      subjectType,
      subjectId: 'help-subject',
      voterWid: 'owner@c.us',
      selectedOptions: [{ id: 'o2', label: 'Option 2', number: 2 }]
    }]);
    await expect(fixture.manager.getLockedPromptLock(prompt.flowPromptId))
      .resolves.toMatchObject({ flowPromptId: prompt.flowPromptId });
    await expect(fixture.manager.acknowledgePromptLock(prompt.flowPromptId)).resolves.toBe(true);
    expect(fixture.flowPrompts[0]?.status).toBe(FlowPromptStatus.CANCELLED);
    await expect(fixture.manager.getLockedPromptLock(prompt.flowPromptId)).resolves.toBeUndefined();
  });

  it('does not lock a private flow when poll readback coverage is incomplete', async () => {
    const fixture = createFlowPromptFixture();
    class IncompleteReadbackTransport extends MockTransportAdapter {
      override async getPollVotes(pollWaMsgId: string): Promise<PollVoteReadback> {
        return {
          pollWaMsgId,
          coverage: 'incomplete',
          source: 'whatsmeow',
          votes: [],
          reason: 'poll_not_registered'
        };
      }
    }
    const transport = new IncompleteReadbackTransport();
    const prompt = await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(3),
      recipientWids: ['owner@c.us'],
      eligibleVoterIdentityIds: ['identity:owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    await expect(fixture.manager.reconcile(prompt.flowPromptId, transport))
      .rejects.toThrow('Poll vote readback');
    expect(fixture.flowPrompts[0]?.status).toBe(FlowPromptStatus.OPEN);
  });
});

function createFlowPromptFixture(
  queue?: unknown,
  runtimeBindingId?: string,
  resolveFlowSessionTranslator?: (flowSessionId: string) => Promise<TranslateFn | undefined>,
  resolvePromptSubjectTranslator?: (prompt: { subjectType: string | null; subjectId: string | null }) => Promise<TranslateFn | undefined>
) {
  const flowSessions: [{
    id: string;
    status: FlowSessionStatus;
    runtimeBindingId: string;
  }] = [{
    id: 'flow-session-1',
    status: FlowSessionStatus.ACTIVE,
    runtimeBindingId: runtimeBindingId ?? 'runtime-1'
  }];
  const flowPrompts: any[] = [];
  const messages: any[] = [];
  const votes: any[] = [];
  const auditRecords: AuditRecordInput[] = [];
  let flowPromptSequence = 1;
  let messageSequence = 1;
  let voteSequence = 1;

  const db: any = {
    flowPrompt: {
      create: async (args: any) => {
        const row = {
          id: `flow-prompt-${flowPromptSequence}`,
          status: FlowPromptStatus.OPEN,
          createdAt: new Date('2026-06-10T00:00:00.000Z'),
          expiresAt: null,
          lockedByIdentityId: null,
          lockedByWid: null,
          lockedAt: null,
          lockedOptionIdsJson: null,
          lockedOptionLabelsJson: null,
          deliveryKey: null,
          deliveryPlanJson: null,
          deliveryRoute: null,
          deliveryLastOutcome: null,
          deliveryLastError: null,
          deliveryFailedAt: null,
          deliveryCompletedAt: null,
          expirationNoticeText: null,
          expirationNoticeSentAt: null,
          expirationNoticeLastError: null,
          ...args.data
        };
        flowPromptSequence += 1;
        flowPrompts.push(row);
        return row;
      },
      updateMany: async (args: any) => {
        const rows = flowPrompts.filter((row) => {
          const where = args.where ?? {};
          const statusMatches = !where.status || (
            typeof where.status === 'object' && Array.isArray(where.status.in)
              ? where.status.in.includes(row.status)
              : row.status === where.status
          );
          const routeMatches = !where.deliveryRoute || row.deliveryRoute === where.deliveryRoute;
          const completedMatches = where.deliveryCompletedAt !== null || row.deliveryCompletedAt === null;
          const noticeSentMatches = where.expirationNoticeSentAt !== null || row.expirationNoticeSentAt === null;
          const expiresAtMatches = !where.expiresAt?.lte || (
            row.expiresAt && row.expiresAt.getTime() <= where.expiresAt.lte.getTime()
          );
          const relationMatches = !where.messages?.none || !messages.some((message) => (
            message.flowPromptId === row.id &&
            (!where.messages.none.deliveryPartKey?.in || where.messages.none.deliveryPartKey.in.includes(message.deliveryPartKey))
          ));
          const owningSession = flowSessions.find((session) => session.id === row.flowSessionId);
          const flowSessionFilter = where.flowSession?.is;
          const flowSessionMatches = !flowSessionFilter || Boolean(
            owningSession
            && (!flowSessionFilter.status || owningSession.status === flowSessionFilter.status)
            && (!flowSessionFilter.runtimeBindingId || owningSession.runtimeBindingId === flowSessionFilter.runtimeBindingId)
          );
          const scopeMatches = (!where.purpose || row.purpose === where.purpose)
            && (!where.subjectType || row.subjectType === where.subjectType)
            && (where.flowSessionId !== null || row.flowSessionId == null);
          return (!where.id || (where.id.in ? where.id.in.includes(row.id) : row.id === where.id)) && scopeMatches && statusMatches && routeMatches && completedMatches && noticeSentMatches && expiresAtMatches && relationMatches && flowSessionMatches;
        });
        for (const row of rows) {
          Object.assign(row, args.data);
        }
        return { count: rows.length };
      },
      findUnique: async (args: any) => {
        const row = flowPrompts.find((poll) => (
          (args.where.id && poll.id === args.where.id) ||
          (args.where.deliveryKey && poll.deliveryKey === args.where.deliveryKey)
        ));
        if (!row) {
          return null;
        }
        return withFlowPromptIncludes(row, args.include);
      },
      update: async (args: any) => {
        const row = flowPrompts.find((poll) => poll.id === args.where.id);
        if (!row) {
          throw new Error(`missing flow prompt: ${args.where.id}`);
        }
        Object.assign(row, args.data);
        return row;
      },
      findFirst: async (args: any) => {
        const row = flowPrompts.find((poll) => {
          const where = args.where ?? {};
          return (
            (!where.purpose || poll.purpose === where.purpose) &&
            (!where.subjectId || poll.subjectId === where.subjectId) &&
            (!where.status || poll.status === where.status)
          );
        });
        return row ? withFlowPromptIncludes(row, args.include) : null;
      },
      findMany: async (args: any) => {
        const rows = flowPrompts
          .filter((row) => {
            const where = args.where ?? {};
            return (
              (!where.purpose || row.purpose === where.purpose) &&
              (!where.subjectType || row.subjectType === where.subjectType) &&
              (!where.status || (where.status.in ? where.status.in.includes(row.status) : row.status === where.status)) &&
              (where.flowSessionId !== null || row.flowSessionId == null) &&
              (!where.eligibleVoterIdentityIdsJson?.array_contains || where.eligibleVoterIdentityIdsJson.array_contains.every((id: string) => row.eligibleVoterIdentityIdsJson.includes(id)))
            );
          })
          .sort((left, right) => {
            const field = args.orderBy ? Object.keys(args.orderBy)[0] : 'createdAt';
            const leftValue = left[field ?? 'createdAt'] as Date | null | undefined;
            const rightValue = right[field ?? 'createdAt'] as Date | null | undefined;
            return (leftValue?.getTime() ?? 0) - (rightValue?.getTime() ?? 0);
          });
        return args.take ? rows.slice(0, args.take) : rows;
      }
    },
    flowPromptMessage: {
      create: async (args: any) => {
        if (args.data.deliveryPartKey && messages.some((message) => message.deliveryPartKey === args.data.deliveryPartKey)) {
          throw new Error(`duplicate delivery part: ${args.data.deliveryPartKey}`);
        }
        const row = {
          id: `flow-prompt-message-${messageSequence}`,
          messageKind: 'poll',
          createdAt: new Date(Date.UTC(2026, 5, 10, 0, 0, messageSequence)),
          ...args.data
        };
        messageSequence += 1;
        messages.push(row);
        return row;
      },
      findUnique: async (args: any) => {
        const row = messages.find((message) => (
          message.pollWaMsgId === args.where.pollWaMsgId ||
          message.id === args.where.id ||
          (args.where.deliveryPartKey && message.deliveryPartKey === args.where.deliveryPartKey)
        ));
        if (!row) {
          return null;
        }
        return {
          ...row,
          ...(args.include?.flowPrompt ? { flowPrompt: flowPrompts.find((poll) => poll.id === row.flowPromptId) } : {})
        };
      },
      findMany: async (args: any) => {
        const rows = messages
          .filter((message) => {
            const where = args.where ?? {};
            const flowPrompt = flowPrompts.find((poll) => poll.id === message.flowPromptId);
            const chatIdMatches = typeof where.chatId === 'object' && Array.isArray(where.chatId.in)
              ? where.chatId.in.includes(message.chatId)
              : !where.chatId || message.chatId === where.chatId;
            const expiryFilter = where.flowPrompt?.OR;
            const expiryMatches = !expiryFilter || expiryFilter.some((condition: any) => (
              (Object.prototype.hasOwnProperty.call(condition, 'expiresAt') && condition.expiresAt === null && !flowPrompt?.expiresAt) ||
              (condition.expiresAt?.gt && flowPrompt?.expiresAt && flowPrompt.expiresAt > condition.expiresAt)
            ));
            return (
              (!where.flowPromptId || message.flowPromptId === where.flowPromptId) &&
              (!where.deliveryPartKey?.in || where.deliveryPartKey.in.includes(message.deliveryPartKey)) &&
              chatIdMatches &&
              (!where.messageKind || message.messageKind === where.messageKind) &&
              (!where.flowPrompt?.status || flowPrompt?.status === where.flowPrompt.status) &&
              (!where.flowPrompt?.purpose?.in || where.flowPrompt.purpose.in.includes(flowPrompt?.purpose)) &&
              expiryMatches
            );
          })
          .sort((left, right) => {
            const direction = args.orderBy?.createdAt ?? 'asc';
            const diff = left.createdAt.getTime() - right.createdAt.getTime();
            return direction === 'desc' ? -diff : diff;
          })
          .map((message) => ({
            ...message,
            ...(args.include?.flowPrompt
              ? { flowPrompt: flowPrompts.find((poll) => poll.id === message.flowPromptId) }
              : {})
          }));
        return args.take ? rows.slice(0, args.take) : rows;
      }
    },
    flowPromptVote: {
      create: async (args: any) => {
        const row = {
          id: `flow-prompt-vote-${voteSequence}`,
          observedAt: new Date('2026-06-10T00:00:00.000Z'),
          ...args.data
        };
        voteSequence += 1;
        votes.push(row);
        return row;
      },
      upsert: async (args: any) => {
        const where = args.where.flowPromptMessageId_voterIdentityId;
        const existing = votes.find((vote) => (
          vote.flowPromptMessageId === where.flowPromptMessageId &&
          vote.voterIdentityId === where.voterIdentityId
        ));
        if (existing) {
          Object.assign(existing, args.update);
          return existing;
        }
        const row = {
          id: `flow-prompt-vote-${voteSequence}`,
          observedAt: new Date('2026-06-10T00:00:00.000Z'),
          ...args.create
        };
        voteSequence += 1;
        votes.push(row);
        return row;
      },
      findMany: async (args: any) => votes
        .filter((vote) => {
          const where = args.where ?? {};
          return (
            (!where.flowPromptId || vote.flowPromptId === where.flowPromptId) &&
            (!where.voterIdentityId || vote.voterIdentityId === where.voterIdentityId)
          );
        })
        .sort((left, right) => left.observedAt.getTime() - right.observedAt.getTime())
    }
  };

  let transactionTail = Promise.resolve();
  db.$queryRaw = vi.fn(async (query: { values?: unknown[] }) => {
    const flowSessionId = query.values?.[0];
    return flowSessions
      .filter((session) => session.id === flowSessionId)
      .map((session) => ({
        id: session.id,
        status: session.status,
        runtimeBindingId: session.runtimeBindingId
      }));
  });
  db.$transaction = vi.fn(async (callback: (tx: typeof db) => Promise<unknown>) => {
    const previousTransaction = transactionTail;
    let releaseTransaction!: () => void;
    transactionTail = new Promise<void>((resolve) => {
      releaseTransaction = resolve;
    });
    await previousTransaction;
    try {
      return await callback(db);
    } finally {
      releaseTransaction();
    }
  });

  function withFlowPromptIncludes(row: any, include: any) {
    return {
      ...row,
      ...(include?.messages ? { messages: messages.filter((message) => message.flowPromptId === row.id) } : {})
    };
  }

  const audit: AuditLogger = {
    record: async (input) => {
      auditRecords.push(input);
    }
  };
  const identityAddresses = new IdentityAddressTestDouble();

  return {
    manager: new FlowPromptManager(
      db as PrismaClient,
      audit,
      queue as never,
      undefined,
      runtimeBindingId,
      identityAddresses as never,
      resolveFlowSessionTranslator,
      resolvePromptSubjectTranslator as never
    ),
    identityAddresses,
    db,
    audit,
    flowSessions,
    flowPrompts,
    messages,
    votes,
    auditRecords
  };
}

function numberedOptions(count: number) {
  return Array.from({ length: count }, (_, index) => ({
    id: `o${index + 1}`,
    label: `Option ${index + 1}`
  }));
}

function flowBackOption(label = 'Go back') {
  return {
    id: FLOW_PROMPT_BACK_OPTION_ID,
    label,
    control: 'back' as const,
    exclusive: true as const,
    suppressLockNotice: true as const
  };
}

function flowSessionPromptOwnership(runtimeBindingId = 'runtime-1') {
  return {
    flowSessionId: 'flow-session-1',
    stepId: 'choice',
    subjectType: runtimeBoundPromptSubjectType({
      runtimeBindingId,
      subjectType: 'FlowSession'
    }),
    subjectId: 'flow-session-1'
  };
}

function pollVote(pollWaMsgId: string, voterWid: string, optionName: string, optionNumber: number): PollVoteEvent {
  return {
    sourceWaMsgId: `false_mock@g.us_vote-${optionNumber}_${voterWid}`,
    pollWaMsgId,
    voterWid,
    selectedOptions: [{ name: optionName, number: optionNumber }],
    selectedOptionIds: [],
    selectedOptionNames: [optionName],
    selectedOptionNumbers: [optionNumber]
  };
}

function mockMessageId(chatId: string, stanzaId: string, botWid = 'bot@mock'): string {
  return chatId.endsWith('@g.us')
    ? `true_${chatId}_${stanzaId}_${botWid}`
    : `true_${chatId}_${stanzaId}`;
}
