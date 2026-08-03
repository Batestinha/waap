import { PollSelectionRule } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { parseCommand } from '../src/adminBot/router/commandParser';
import {
  buildOwnerFlowPromptQuestion,
  registerOwnerCommands
} from '../src/adminBot/commands/ownerCommands';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { identityAddressResolution } from './identityAddressTestDouble';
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

  it('includes deterministic owner commands in the flow prompt question', () => {
    expect(
      buildOwnerFlowPromptQuestion({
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

  it('routes deterministic owner decisions through the generic flow prompt lock sink', async () => {
    const router = new CommandRouter({
      authorize: async () => ({ allowed: true })
    } as never);
    const transport = new MockTransportAdapter();
    const lock = {
      flowPromptId: 'flow-prompt-1',
      purpose: 'owner.onboarding',
      subjectType: 'OwnerOtpSession',
      subjectId: 'session-1',
      voterWid: 'owner@c.us',
      selectedOptions: [{ id: 'approve', label: 'Approve', number: 1 }],
      selectionRule: PollSelectionRule.SINGLE
    };
    const flowEngine = {
      lockPromptBySubject: vi.fn().mockResolvedValue({ handled: true, locked: true, lock })
    };
    const lockSink = vi.fn().mockResolvedValue(true);

    registerOwnerCommands(router, {} as never, flowEngine as never, lockSink);

    const command = parseCommand('/om accept session-1');
    if (!command) {
      throw new Error('expected command');
    }
    await router.route({
      message: messageFor('owner@c.us'),
      command,
      transport,
      actor: {
        wid: 'owner@c.us',
        aliases: ['owner@c.us'],
        identityAddress: identityAddressResolution('owner@c.us'),
        fromMe: false
      }
    });

    expect(flowEngine.lockPromptBySubject).toHaveBeenCalledWith({
      purpose: 'owner.onboarding',
      subjectId: 'session-1',
      voterWid: 'owner@c.us',
      voterWids: ['owner@c.us'],
      optionIds: ['approve'],
      transport,
      source: 'command',
      t: expect.any(Function)
    });
    expect(lockSink).toHaveBeenCalledWith(lock, transport);
  });

  it('does not register legacy OTP claim commands', () => {
    const router = new CommandRouter();

    registerOwnerCommands(router, {} as never, {} as never, vi.fn());

    expect(router.listCommands().some((command) => command.namespace === 'claim')).toBe(false);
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
    links: [],
    mentions: [],
    context: 'private',
    raw: { _data: rawData }
  };
}
