import { PollSelectionRule } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { parseCommand } from '../src/adminBot/router/commandParser';
import {
  buildClaimCompatibilityCommand,
  buildOwnerDecisionPollQuestion,
  parseBareClaim,
  registerOwnerCommands,
  routeClaimCompatibility
} from '../src/adminBot/commands/ownerCommands';
import { MockTransportAdapter, type NormalizedMessage } from '../src/platform/transport/transportTypes';
import { formatUserLabel } from '../src/platform/identity/userLabel';
import { I18nService } from '../src/platform/i18n';

describe('owner manager commands', () => {
  it('formats user labels with display name followed by WID', () => {
    expect(formatUserLabel('351912345678@c.us', 'Saved Contact')).toBe('Saved Contact (351912345678@c.us)');
  });

  it('falls back to phone number followed by WID when no display name is available', () => {
    expect(formatUserLabel('351912345678@c.us')).toBe('+351912345678 (351912345678@c.us)');
  });

  it('does not duplicate WID when no friendlier label is available', () => {
    expect(formatUserLabel('user@mock')).toBe('user@mock');
    expect(formatUserLabel('user@mock', 'user@mock')).toBe('user@mock');
  });

  it('includes deterministic owner commands in the decision poll question', () => {
    expect(
      buildOwnerDecisionPollQuestion({
        requesterLabel: 'Saved Contact (351912345678@c.us)',
        requesterWid: '351912345678@c.us',
        sessionId: 'session-1',
        t: new I18nService().translator('en')
      })
    ).toBe(
      [
        'New subowner approval request',
        'Requester: Saved Contact (351912345678@c.us)',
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
      voterWids: ['owner@c.us'],
      optionIds: ['approve'],
      transport,
      source: 'command'
    });
    expect(lockSink).toHaveBeenCalledWith(lock, transport);
  });

  it('parses legacy bare claim input into the claim command shape', () => {
    const message = { ...messageFor('candidate@c.us'), body: '123456789' };

    expect(parseBareClaim(message)).toBe('123456789');
    expect(buildClaimCompatibilityCommand(message.body)).toEqual({
      namespace: 'claim',
      subcommand: '123456789',
      args: [],
      rawArgs: '123456789',
      mentions: [],
      rawBody: '/claim 123456789'
    });
  });

  it('does not treat group bare numeric messages as claim compatibility', () => {
    expect(parseBareClaim({
      ...messageFor('candidate@c.us'),
      chatId: 'group@g.us',
      body: '123456789',
      context: 'group'
    })).toBeNull();
  });

  it('routes slash claim commands through the registered command audit path', async () => {
    const audit = { record: vi.fn().mockResolvedValue(undefined) };
    const router = new CommandRouter({
      authorize: async () => ({ allowed: true })
    } as never, audit as never);
    const ownerManager = {
      claimSubowner: vi.fn().mockResolvedValue({ ok: false, reason: 'bad code' })
    };
    const transport = new MockTransportAdapter();

    registerOwnerCommands(router, ownerManager as never, {} as never, vi.fn());
    await router.route({
      message: { ...messageFor('candidate@c.us'), body: '/claim 123456789' },
      command: requiredCommand('/claim 123456789'),
      transport
    });

    expect(ownerManager.claimSubowner).toHaveBeenCalledWith('123456789', 'candidate@c.us', true);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'subowner.claim.attempt',
      metadataJson: expect.objectContaining({
        outcome: 'allowed',
        command: '/claim *'
      })
    }));
  });

  it('routes claim compatibility through the command router audit path', async () => {
    const audit = { record: vi.fn().mockResolvedValue(undefined) };
    const router = new CommandRouter({
      authorize: async () => ({ allowed: true })
    } as never, audit as never);
    const ownerManager = {
      claimSubowner: vi.fn().mockResolvedValue({ ok: false, reason: 'bad code' })
    };
    const transport = new MockTransportAdapter();

    registerOwnerCommands(router, ownerManager as never, {} as never, vi.fn());
    await routeClaimCompatibility({
      message: { ...messageFor('candidate@c.us'), body: '123456789' },
      claimInput: '123456789',
      commandRouter: router,
      transport
    });

    expect(ownerManager.claimSubowner).toHaveBeenCalledWith('123456789', 'candidate@c.us', true);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'subowner.claim.attempt',
      metadataJson: expect.objectContaining({
        outcome: 'allowed',
        command: '/claim *'
      })
    }));
    expect(transport.sentMessages).toMatchObject([
      { chatId: 'candidate@c.us', kind: 'text', payload: { text: 'bad code' } }
    ]);
  });

});

function requiredCommand(body: string) {
  const command = parseCommand(body);
  if (!command) {
    throw new Error(`expected command for ${body}`);
  }
  return command;
}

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
    links: [],
    mentionedWids: [],
    context: 'private',
    raw: { _data: rawData }
  };
}
