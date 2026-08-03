import { describe, expect, it, vi } from 'vitest';
import { FlowPromptStatus, PollSelectionRule, type PrismaClient } from '@prisma/client';
import type { AuditLogger, AuditRecordInput } from '../src/platform/audit/auditLog';
import { FlowPromptManager } from '../src/adminBot/flows/flowPromptManager';
import { runtimeBoundPromptSubjectType } from '../src/adminBot/flows/runtimeBoundPrompt';
import {
  MockTransportAdapter,
  type PollVoteReadback,
  type PollVoteEvent,
  type PollVoteUpdate
} from './support/transportTypes';

const TEST_POLL_TITLE_CHARACTER_LIMIT = 16;
const TEST_POLL_OPTION_CHARACTER_LIMIT = 12;

describe('FlowPromptManager', () => {
  it('numbers entries and splits continuation polls with the down-arrow title when a prompt exceeds the per-poll option limit', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    const prompt = await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose options',
      options: numberedOptions(12),
      recipientWids: ['owner@c.us'],
      selectionRule: PollSelectionRule.MULTIPLE,
      minSelections: 2,
      maxSelections: 3,
      maxOptionsPerPoll: 5
    }, transport);

    expect(prompt.messageIds).toEqual([
      mockMessageId('owner@c.us', 'mock-poll-1'),
      mockMessageId('owner@c.us', 'mock-poll-2'),
      mockMessageId('owner@c.us', 'mock-poll-3')
    ]);
    expect(transport.sentMessages).toMatchObject([
      {
        chatId: 'owner@c.us',
        kind: 'poll',
        payload: {
          question: 'Choose options',
          options: ['1) Option 1', '2) Option 2', '3) Option 3', '4) Option 4', '5) Option 5'],
          config: { allowMultipleAnswers: true }
        }
      },
      {
        chatId: 'owner@c.us',
        kind: 'poll',
        payload: {
          question: '⬇️',
          options: ['6) Option 6', '7) Option 7', '8) Option 8', '9) Option 9', '10) Option 10'],
          config: { allowMultipleAnswers: true }
        }
      },
      {
        chatId: 'owner@c.us',
        kind: 'poll',
        payload: {
          question: '⬇️',
          options: ['11) Option 11', '12) Option 12'],
          config: { allowMultipleAnswers: true }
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

  it('does not enqueue generic reconciliation when a prompt owns local readback', async () => {
    const queue = { add: vi.fn().mockResolvedValue(undefined) };
    const fixture = createFlowPromptFixture(queue);

    await fixture.manager.prompt({
      purpose: 'core.help.navigation',
      subjectId: 'help-subject',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE,
      scheduleReconciliation: false
    }, new MockTransportAdapter());

    expect(queue.add).not.toHaveBeenCalled();
  });

  it('cancels the prompt and fails when dispatch returns no message ids', async () => {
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
      selectionRule: PollSelectionRule.SINGLE,
      t: (key) => key
    }, new DroppingTransport())).rejects.toThrow('Flow prompt dispatch did not produce a WhatsApp message id.');

    expect(fixture.flowPrompts[0]).toMatchObject({
      status: FlowPromptStatus.CANCELLED
    });
    expect(fixture.messages).toEqual([]);
    expect(promptTranslatorIds(fixture.manager)).toEqual([]);
    expect(fixture.auditRecords).toEqual([]);
  });

  it('cancels the prompt and clears its translator when transport dispatch throws', async () => {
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
      selectionRule: PollSelectionRule.SINGLE,
      t: (key) => key
    }, new ThrowingTransport())).rejects.toThrow('transport dispatch failed');

    expect(fixture.flowPrompts[0]).toMatchObject({
      status: FlowPromptStatus.CANCELLED
    });
    expect(fixture.messages).toEqual([]);
    expect(promptTranslatorIds(fixture.manager)).toEqual([]);
    expect(fixture.auditRecords).toEqual([]);
  });

  it('cancels the prompt and clears its translator when message persistence throws', async () => {
    const fixture = createFlowPromptFixture();
    fixture.db.flowPromptMessage.create = vi.fn().mockRejectedValue(new Error('message persistence failed'));

    await expect(fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE,
      t: (key) => key
    }, new MockTransportAdapter())).rejects.toThrow('message persistence failed');

    expect(fixture.flowPrompts[0]).toMatchObject({
      status: FlowPromptStatus.CANCELLED
    });
    expect(fixture.messages).toEqual([]);
    expect(promptTranslatorIds(fixture.manager)).toEqual([]);
    expect(fixture.auditRecords).toEqual([]);
  });

  it('cancels the prompt and clears its translator when reconciliation scheduling throws', async () => {
    const queue = {
      add: vi.fn().mockRejectedValue(new Error('reconciliation scheduling failed'))
    };
    const fixture = createFlowPromptFixture(queue);

    await expect(fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE,
      t: (key) => key
    }, new MockTransportAdapter())).rejects.toThrow('reconciliation scheduling failed');

    expect(fixture.flowPrompts[0]).toMatchObject({
      status: FlowPromptStatus.CANCELLED
    });
    expect(fixture.messages).toHaveLength(1);
    expect(promptTranslatorIds(fixture.manager)).toEqual([]);
    expect(fixture.auditRecords).toEqual([]);
  });

  it('treats quoted numeric replies as decision selections', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter('bot@mock', [], [
      { wid: '351920121402@c.us', displayName: 'Diogo Batista' }
    ]);

    await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose options',
      options: numberedOptions(12),
      recipientWids: ['351920121402@c.us'],
      selectionRule: PollSelectionRule.MULTIPLE,
      minSelections: 3,
      maxSelections: 3,
      maxOptionsPerPoll: 5
    }, transport);

    const quotedMessageId = mockMessageId('351920121402@c.us', 'mock-poll-1');
    const result = await fixture.manager.observeQuotedReply({
      quotedMessageId,
      voterWid: '351920121402@c.us',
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
      lockedByWid: '351920121402@c.us',
      lockedOptionIdsJson: ['o2', 'o7', 'o12'],
      lockedOptionLabelsJson: ['Option 2', 'Option 7', 'Option 12']
    });
    expect(transport.sentMessages.at(-1)).toMatchObject({
      chatId: '351920121402@c.us',
      kind: 'text',
      payload: {
        text: 'Diogo Batista locked choice: Option 2, Option 7, Option 12.',
        options: { quotedMessageId }
      }
    });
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

  it('does not consume quoted slash commands as free-text selections', async () => {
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
      status: FlowPromptStatus.CANCELLED
    });
    expect(fixture.votes).toEqual([]);
    expect(transport.sentMessages).toHaveLength(2);
  });

  it('does not consume private plain slash commands as free-text selections', async () => {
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
      status: FlowPromptStatus.CANCELLED
    });
    expect(fixture.votes).toEqual([]);
    expect(transport.sentMessages).toHaveLength(2);
  });

  it('does not consume quoted free-text replies for strict choice prompts', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    await expect(fixture.manager.observeQuotedReply({
      quotedMessageId: mockMessageId('owner@c.us', 'mock-poll-1'),
      voterWid: 'owner@c.us',
      body: 'Cascais',
      transport
    })).resolves.toEqual({ handled: false });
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
      selectionRule: PollSelectionRule.SINGLE,
      t: (key, params) => key === 'core.flow.choiceLocked'
        ? `${params?.voter} bloqueou a escolha: ${params?.choices}.`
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
        text: 'owner@c.us bloqueou a escolha: Option 2.',
        options: { quotedMessageId }
      }
    });
  });

  it('sends long prompts as text and uses the down-arrow title for the first poll title', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter('bot@mock', [], [], {
      titleMaxCharacters: TEST_POLL_TITLE_CHARACTER_LIMIT
    });
    const longQuestion = 'Q'.repeat(TEST_POLL_TITLE_CHARACTER_LIMIT + 1);

    const prompt = await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: longQuestion,
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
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
    const transport = new MockTransportAdapter('bot@mock', [], [], {
      optionMaxCharacters: TEST_POLL_OPTION_CHARACTER_LIMIT
    });
    const longLabel = 'A'.repeat(TEST_POLL_OPTION_CHARACTER_LIMIT + 1);

    const prompt = await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: [
        { id: 'long', label: longLabel },
        { id: 'short', label: 'Short option' }
      ],
      recipientWids: ['owner@c.us'],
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
        payload: { text: `1) ${longLabel}\n2) Short option` }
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
        payload: { text: '1) Sintra, Lisbon, Portugal' }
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
        { id: 'assistant', label: 'Assistant' },
        { id: 'events', label: 'Community events' }
      ],
      recipientWids: ['owner@c.us'],
      eligibleVoterWids: ['owner@c.us'],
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
        text: 'Help\nFeatures available here:\n1) Assistant\n2) Community events'
      }
    }]);
    expect(fixture.messages).toMatchObject([{
      pollWaMsgId: prompt.messageIds[0],
      messageKind: 'text'
    }]);

    const result = await fixture.manager.observeQuotedReply({
      quotedMessageId: prompt.messageIds[0]!,
      voterWid: 'owner@c.us',
      body: '1',
      transport
    });

    expect(result).toMatchObject({
      handled: true,
      locked: true,
      lock: {
        selectedOptions: [{ id: 'assistant', label: 'Assistant', number: 1 }]
      }
    });
    expect(transport.sentMessages).toHaveLength(1);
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
      eligibleVoterWids: ['owner@c.us'],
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
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    const questionMessageId = mockMessageId('owner@c.us', 'mock-text-1');
    expect(prompt.messageIds).toEqual([questionMessageId]);
    expect(transport.sentMessages).toMatchObject([
      {
        chatId: 'owner@c.us',
        kind: 'text',
        payload: { text: 'Nothing found. Try another location.' }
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
    const transport = new MockTransportAdapter('bot@mock', [], [], {
      optionMaxCharacters: TEST_POLL_OPTION_CHARACTER_LIMIT
    });
    const longLabel = 'A'.repeat(TEST_POLL_OPTION_CHARACTER_LIMIT + 1);

    await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: [
        { id: 'long', label: longLabel },
        { id: 'short', label: 'Short option' }
      ],
      recipientWids: ['owner@c.us'],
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
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    expect(prompt.messageIds).toEqual([mockMessageId('owner@c.us', 'mock-poll-1')]);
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
      eligibleVoterWids: ['owner@c.us'],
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
        payload: { text: '1) Option 1\n2) Option 2' }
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
  });

  it('prefers private polls even when a group fallback is available', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter();

    await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      privateDeliveryFallback: {
        chatId: 'group@g.us',
        mentionedWids: ['owner@c.us']
      },
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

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

  it('maps from-me private replies to the current bot WID for self-addressed flow prompts', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter('owner@c.us');

    await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterWids: ['owner@c.us'],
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

  it('maps quoted from-me private replies to the current bot WID for eligibility checks', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter('owner@c.us');

    await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterWids: ['owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    const result = await fixture.manager.observeQuotedReply({
      quotedMessageId: mockMessageId('owner@c.us', 'mock-poll-1'),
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

  it('maps from-me poll vote updates to the current bot WID for self-addressed flow prompts', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter('owner@c.us');

    await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterWids: ['owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    const result = await fixture.manager.observeVote({
      ...pollVote(mockMessageId('owner@c.us', 'mock-poll-1'), 'owner-device@lid', '2) Option 2', 2),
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

  it('maps poll vote contact aliases before flow-prompt eligibility checks', async () => {
    const fixture = createFlowPromptFixture();
    const transport = new MockTransportAdapter('bot@mock', [], [], {}, {
      'owner-device@lid': ['owner@c.us']
    });

    await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      eligibleVoterWids: ['owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    const result = await fixture.manager.observeVote(
      pollVote(mockMessageId('owner@c.us', 'mock-poll-1'), 'owner-device@lid', '1) Option 1', 1),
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
      eligibleVoterWids: ['118000720031768:12@lid'],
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
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    await expect(fixture.manager.reconcile(prompt.flowPromptId, transport))
      .rejects.toThrow('Poll vote readback');
    expect(fixture.flowPrompts[0]?.status).toBe(FlowPromptStatus.OPEN);
  });
});

function createFlowPromptFixture(queue?: unknown, runtimeBindingId?: string) {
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
          lockedByWid: null,
          lockedAt: null,
          lockedOptionIdsJson: null,
          lockedOptionLabelsJson: null,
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
          return (!where.id || row.id === where.id) && statusMatches;
        });
        for (const row of rows) {
          Object.assign(row, args.data);
        }
        return { count: rows.length };
      },
      findUnique: async (args: any) => {
        const row = flowPrompts.find((poll) => poll.id === args.where.id);
        if (!row) {
          return null;
        }
        return withFlowPromptIncludes(row, args.include);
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
              (!where.status || row.status === where.status)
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
        const row = messages.find((message) => message.pollWaMsgId === args.where.pollWaMsgId || message.id === args.where.id);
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
              chatIdMatches &&
              (!where.messageKind || message.messageKind === where.messageKind) &&
              (!where.flowPrompt?.status || flowPrompt?.status === where.flowPrompt.status) &&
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
        const where = args.where.flowPromptMessageId_voterWid;
        const existing = votes.find((vote) => (
          vote.flowPromptMessageId === where.flowPromptMessageId &&
          vote.voterWid === where.voterWid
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
            (!where.voterWid || vote.voterWid === where.voterWid)
          );
        })
        .sort((left, right) => left.observedAt.getTime() - right.observedAt.getTime())
    }
  };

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

  return {
    manager: new FlowPromptManager(
      db as PrismaClient,
      audit,
      queue as never,
      undefined,
      runtimeBindingId
    ),
    db,
    audit,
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

function promptTranslatorIds(manager: FlowPromptManager): string[] {
  return [...(manager as unknown as {
    promptTranslators: Map<string, unknown>;
  }).promptTranslators.keys()];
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
