import { PollSelectionRule } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { CommandRouter } from '../src/router/commandRouter';
import { parseCommand } from '../src/router/commandParser';
import {
  buildOwnerDecisionPollQuestion,
  formatOwnerOnboardingRequester,
  registerOwnerCommands
} from '../src/features/ownerManager/commands';
import { MockTransportAdapter, type NormalizedMessage } from '../src/wa/transportTypes';

describe('owner manager commands', () => {
  it('formats owner poll requester labels with the saved contact name first', async () => {
    const transport = new MockTransportAdapter('bot@mock', [], [
      { wid: '351912345678@c.us', displayName: 'Saved Contact' }
    ]);

    await expect(formatOwnerOnboardingRequester(messageFor('351912345678@c.us'), transport)).resolves.toBe(
      '"Saved Contact"(+351912345678)'
    );
  });

  it('falls back to the WhatsApp notify name when there is no saved contact name', async () => {
    const transport = new MockTransportAdapter();

    await expect(
      formatOwnerOnboardingRequester(messageFor('351912345678@c.us', { notifyName: 'Public Name' }), transport)
    ).resolves.toBe('"Public Name"(+351912345678)');
  });

  it('falls back to the phone number without a duplicate phone suffix', async () => {
    const transport = new MockTransportAdapter();

    await expect(formatOwnerOnboardingRequester(messageFor('351912345678@c.us'), transport)).resolves.toBe(
      '+351912345678'
    );
  });

  it('includes deterministic owner commands in the decision poll question', () => {
    expect(
      buildOwnerDecisionPollQuestion({
        requesterLabel: '"Saved Contact"(+351912345678)',
        requesterWid: '351912345678@c.us',
        sessionId: 'session-1'
      })
    ).toBe(
      [
        'New subowner authentication session',
        'Requester: "Saved Contact"(+351912345678)',
        'WID: 351912345678@c.us',
        'Session: session-1',
        'Fallback if poll choice is not detected: reply /om accept, /om refuse, or /om block using the session above.'
      ].join('\n')
    );
  });

  it('routes deterministic owner decisions through the generic decision lock sink', async () => {
    const router = new CommandRouter({
      authorize: async () => ({ allowed: true })
    } as never);
    const transport = new MockTransportAdapter();
    const lock = {
      decisionPollId: 'decision-poll-1',
      purpose: 'owner.onboarding',
      subjectType: 'OwnerOtpSession',
      subjectId: 'session-1',
      voterWid: 'owner@c.us',
      selectedOptions: [{ id: 'approve', label: 'Approve', number: 1 }],
      selectionRule: PollSelectionRule.SINGLE
    };
    const decisionPolls = {
      lockBySubject: vi.fn().mockResolvedValue({ handled: true, locked: true, lock })
    };
    const lockSink = vi.fn().mockResolvedValue(true);

    registerOwnerCommands(router, {} as never, decisionPolls as never, lockSink);

    const command = parseCommand('/om accept session-1');
    if (!command) {
      throw new Error('expected command');
    }
    await router.route({
      message: messageFor('owner@c.us'),
      command,
      transport
    });

    expect(decisionPolls.lockBySubject).toHaveBeenCalledWith({
      purpose: 'owner.onboarding',
      subjectId: 'session-1',
      voterWid: 'owner@c.us',
      optionIds: ['approve'],
      transport,
      source: 'command'
    });
    expect(lockSink).toHaveBeenCalledWith(lock, transport);
  });

  it('schedules decision poll reconciliation after creating an owner request poll', async () => {
    const router = new CommandRouter({
      authorize: async () => ({ allowed: true })
    } as never);
    const transport = new MockTransportAdapter('bot@mock', [], [
      { wid: 'requester@c.us', displayName: 'Requester' }
    ]);
    const expiresAt = new Date(Date.now() + 5 * 60_000);
    const ownerManager = {
      getOwnerWid: vi.fn().mockResolvedValue('owner@c.us'),
      requestNewOwnerSession: vi.fn().mockResolvedValue({
        status: 'created',
        session: {
          sessionId: 'session-1',
          requesterWid: 'requester@c.us',
          expiresAt
        }
      }),
      listOwnerDecisionRecipientWids: vi.fn().mockResolvedValue(['owner@c.us'])
    };
    const decisionPolls = {
      prompt: vi.fn().mockResolvedValue({
        decisionPollId: 'decision-poll-1',
        messageIds: ['poll-message-1']
      })
    };
    const queue = {
      add: vi.fn().mockResolvedValue(undefined)
    };

    registerOwnerCommands(router, ownerManager as never, decisionPolls as never, vi.fn(), queue as never);

    const command = parseCommand('/om new-owner');
    if (!command) {
      throw new Error('expected command');
    }
    await router.route({
      message: messageFor('requester@c.us'),
      command,
      transport
    });

    expect(queue.add).toHaveBeenCalledWith(
      'decisionPoll.reconcile',
      { type: 'decisionPoll.reconcile', payload: { decisionPollId: 'decision-poll-1' } },
      expect.objectContaining({
        delay: 5_000,
        jobId: 'decisionPoll.reconcile:decision-poll-1:0'
      })
    );
  });
});

function messageFor(wid: string, rawData: { notifyName?: string } = {}): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: wid,
    authorWid: wid,
    senderWid: wid,
    fromMe: false,
    timestamp: new Date('2026-06-10T00:00:00.000Z'),
    type: 'chat',
    body: '/om new-owner',
    hasMedia: false,
    mentionedWids: [],
    context: 'private',
    raw: { _data: rawData }
  };
}
