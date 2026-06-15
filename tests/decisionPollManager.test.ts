import { describe, expect, it, vi } from 'vitest';
import { DecisionPollStatus, PollSelectionRule, type PrismaClient } from '@prisma/client';
import type { AuditLogger, AuditRecordInput } from '../src/platform/audit/auditLog';
import { DecisionPollManager } from '../src/platform/decisionPolls/decisionPollManager';
import { MockTransportAdapter, type PollVoteUpdate } from '../src/platform/transport/transportTypes';

const TEST_POLL_TITLE_CHARACTER_LIMIT = 16;
const TEST_POLL_OPTION_CHARACTER_LIMIT = 12;

describe('DecisionPollManager', () => {
  it('numbers entries and splits continuation polls with the down-arrow title when a prompt exceeds the per-poll option limit', async () => {
    const fixture = createDecisionPollFixture();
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

    expect(prompt.messageIds).toEqual(['mock-poll-1', 'mock-poll-2', 'mock-poll-3']);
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
  });

  it('schedules delayed reconciliation for every decision poll prompt when a queue is configured', async () => {
    const queue = {
      add: vi.fn().mockResolvedValue(undefined)
    };
    const fixture = createDecisionPollFixture(queue);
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
      'decisionPoll.reconcile',
      { type: 'decisionPoll.reconcile', payload: { decisionPollId: prompt.decisionPollId } },
      expect.objectContaining({
        delay: 5_000,
        jobId: `decisionPoll.reconcile:${prompt.decisionPollId}:0`
      })
    );
  });

  it('treats quoted numeric replies as decision selections', async () => {
    const fixture = createDecisionPollFixture();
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

    const result = await fixture.manager.observeQuotedReply({
      quotedMessageId: 'mock-poll-1',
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
    expect(fixture.decisionPolls[0]).toMatchObject({
      status: DecisionPollStatus.LOCKED,
      lockedByWid: '351920121402@c.us',
      lockedOptionIdsJson: ['o2', 'o7', 'o12'],
      lockedOptionLabelsJson: ['Option 2', 'Option 7', 'Option 12']
    });
    expect(transport.sentMessages.at(-1)).toMatchObject({
      chatId: '351920121402@c.us',
      kind: 'text',
      payload: {
        text: "Diogo Batista (351920121402@c.us) chose 'Option 2, Option 7, Option 12'.",
        options: { quotedMessageId: 'mock-poll-1' }
      }
    });
  });

  it('sends long prompts as text and uses the down-arrow title for the first poll title', async () => {
    const fixture = createDecisionPollFixture();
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

    expect(prompt.messageIds).toEqual(['mock-text-1', 'mock-poll-2']);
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
  });

  it('sends long entries as a numbered text message that can receive quoted replies', async () => {
    const fixture = createDecisionPollFixture();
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

    expect(prompt.messageIds).toEqual(['mock-text-1', 'mock-text-2']);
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
        pollWaMsgId: 'mock-text-1',
        messageKind: 'text'
      },
      {
        chatId: 'owner@c.us',
        pollWaMsgId: 'mock-text-2',
        messageKind: 'text'
      }
    ]);

    const result = await fixture.manager.observeQuotedReply({
      quotedMessageId: 'mock-text-2',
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

  it('accepts quoted replies to a separately sent question message', async () => {
    const fixture = createDecisionPollFixture();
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
      quotedMessageId: 'mock-text-1',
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

  it('uses polls for decision polls sent to the current bot account', async () => {
    const fixture = createDecisionPollFixture();
    const transport = new MockTransportAdapter('owner@c.us');

    const prompt = await fixture.manager.prompt({
      purpose: 'test.decision',
      subjectId: 'subject-1',
      question: 'Choose one',
      options: numberedOptions(2),
      recipientWids: ['owner@c.us'],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    expect(prompt.messageIds).toEqual(['mock-poll-1']);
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
  });

  it('maps from-me private replies to the current bot WID for self-addressed decision polls', async () => {
    const fixture = createDecisionPollFixture();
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
    const fixture = createDecisionPollFixture();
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
      quotedMessageId: 'mock-poll-1',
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

  it('maps from-me poll vote updates to the current bot WID for self-addressed decision polls', async () => {
    const fixture = createDecisionPollFixture();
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
      ...pollVote('mock-poll-1', 'owner-device@lid', '2) Option 2', 2),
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

  it('maps poll vote contact aliases before decision-poll eligibility checks', async () => {
    const fixture = createDecisionPollFixture();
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
      pollVote('mock-poll-1', 'owner-device@lid', '1) Option 1', 1),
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

  it('rejects multiple choices for a single-choice decision poll', async () => {
    const fixture = createDecisionPollFixture();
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
      quotedMessageId: 'mock-poll-1',
      voterWid: 'owner@c.us',
      body: '1 / 2',
      transport
    });

    expect(result).toEqual({ handled: true, locked: false, reason: 'invalid_selection' });
    expect(fixture.decisionPolls[0]?.status).toBe(DecisionPollStatus.OPEN);
  });

  it('can reconcile missed WhatsApp poll vote events from transport readback', async () => {
    const fixture = createDecisionPollFixture();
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

    const results = await fixture.manager.reconcile(prompt.decisionPollId, transport);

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
});

function createDecisionPollFixture(queue?: unknown) {
  const decisionPolls: any[] = [];
  const messages: any[] = [];
  const votes: any[] = [];
  const auditRecords: AuditRecordInput[] = [];
  let decisionPollSequence = 1;
  let messageSequence = 1;
  let voteSequence = 1;

  const db: any = {
    decisionPoll: {
      create: async (args: any) => {
        const row = {
          id: `decision-poll-${decisionPollSequence}`,
          status: DecisionPollStatus.OPEN,
          createdAt: new Date('2026-06-10T00:00:00.000Z'),
          expiresAt: null,
          lockedByWid: null,
          lockedAt: null,
          lockedOptionIdsJson: null,
          lockedOptionLabelsJson: null,
          ...args.data
        };
        decisionPollSequence += 1;
        decisionPolls.push(row);
        return row;
      },
      updateMany: async (args: any) => {
        const rows = decisionPolls.filter((row) => {
          const where = args.where ?? {};
          return (!where.id || row.id === where.id) && (!where.status || row.status === where.status);
        });
        for (const row of rows) {
          Object.assign(row, args.data);
        }
        return { count: rows.length };
      },
      findUnique: async (args: any) => {
        const row = decisionPolls.find((poll) => poll.id === args.where.id);
        if (!row) {
          return null;
        }
        return withDecisionPollIncludes(row, args.include);
      },
      findFirst: async (args: any) => {
        const row = decisionPolls.find((poll) => {
          const where = args.where ?? {};
          return (
            (!where.purpose || poll.purpose === where.purpose) &&
            (!where.subjectId || poll.subjectId === where.subjectId) &&
            (!where.status || poll.status === where.status)
          );
        });
        return row ? withDecisionPollIncludes(row, args.include) : null;
      }
    },
    decisionPollMessage: {
      create: async (args: any) => {
        const row = {
          id: `decision-poll-message-${messageSequence}`,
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
          ...(args.include?.decisionPoll ? { decisionPoll: decisionPolls.find((poll) => poll.id === row.decisionPollId) } : {})
        };
      },
      findMany: async (args: any) => {
        const rows = messages
          .filter((message) => {
            const where = args.where ?? {};
            const decisionPoll = decisionPolls.find((poll) => poll.id === message.decisionPollId);
            const chatIdMatches = typeof where.chatId === 'object' && Array.isArray(where.chatId.in)
              ? where.chatId.in.includes(message.chatId)
              : !where.chatId || message.chatId === where.chatId;
            const expiryFilter = where.decisionPoll?.OR;
            const expiryMatches = !expiryFilter || expiryFilter.some((condition: any) => (
              (Object.prototype.hasOwnProperty.call(condition, 'expiresAt') && condition.expiresAt === null && !decisionPoll?.expiresAt) ||
              (condition.expiresAt?.gt && decisionPoll?.expiresAt && decisionPoll.expiresAt > condition.expiresAt)
            ));
            return (
              (!where.decisionPollId || message.decisionPollId === where.decisionPollId) &&
              chatIdMatches &&
              (!where.messageKind || message.messageKind === where.messageKind) &&
              (!where.decisionPoll?.status || decisionPoll?.status === where.decisionPoll.status) &&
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
            ...(args.include?.decisionPoll
              ? { decisionPoll: decisionPolls.find((poll) => poll.id === message.decisionPollId) }
              : {})
          }));
        return args.take ? rows.slice(0, args.take) : rows;
      }
    },
    decisionPollVote: {
      create: async (args: any) => {
        const row = {
          id: `decision-poll-vote-${voteSequence}`,
          observedAt: new Date('2026-06-10T00:00:00.000Z'),
          ...args.data
        };
        voteSequence += 1;
        votes.push(row);
        return row;
      },
      upsert: async (args: any) => {
        const where = args.where.decisionPollMessageId_voterWid;
        const existing = votes.find((vote) => (
          vote.decisionPollMessageId === where.decisionPollMessageId &&
          vote.voterWid === where.voterWid
        ));
        if (existing) {
          Object.assign(existing, args.update);
          return existing;
        }
        const row = {
          id: `decision-poll-vote-${voteSequence}`,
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
            (!where.decisionPollId || vote.decisionPollId === where.decisionPollId) &&
            (!where.voterWid || vote.voterWid === where.voterWid)
          );
        })
        .sort((left, right) => left.observedAt.getTime() - right.observedAt.getTime())
    }
  };

  function withDecisionPollIncludes(row: any, include: any) {
    return {
      ...row,
      ...(include?.messages ? { messages: messages.filter((message) => message.decisionPollId === row.id) } : {})
    };
  }

  const audit: AuditLogger = {
    record: async (input) => {
      auditRecords.push(input);
    }
  };

  return {
    manager: new DecisionPollManager(db as PrismaClient, audit, queue as never),
    decisionPolls,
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

function pollVote(pollWaMsgId: string, voterWid: string, optionName: string, optionNumber: number): PollVoteUpdate {
  return {
    pollWaMsgId,
    voterWid,
    selectedOptions: [{ name: optionName, number: optionNumber }],
    selectedOptionIds: [],
    selectedOptionNames: [optionName],
    selectedOptionNumbers: [optionNumber]
  };
}
