import { describe, expect, it, vi } from 'vitest';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { registerLanguageCommands } from '../src/platform/i18n';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { identityAddressResolution } from './identityAddressTestDouble';

describe('language commands', () => {
  it('uses validate-specific usage text when /language validate is missing a path', async () => {
    const router = new CommandRouter({
      authorize: async () => ({ allowed: true })
    } as never);
    const i18n = {
      validateDirectory: vi.fn()
    };

    registerLanguageCommands(router, i18n as never);

    const result = await router.route({
      message: message('/language validate'),
      command: requiredCommand('/language validate'),
      transport: new MockTransportAdapter(),
      actor: {
        wid: 'owner@c.us',
        aliases: ['owner@c.us'],
        identityAddress: identityAddressResolution('owner@c.us'),
        fromMe: false
      }
    });

    expect(result.response).toEqual({
      kind: 'text',
      text: 'Usage: /language validate /path/to/language-pack'
    });
    expect(i18n.validateDirectory).not.toHaveBeenCalled();
  });
});

function requiredCommand(body: string) {
  const command = parseCommand(body);
  if (!command) {
    throw new Error(`Expected command for ${body}`);
  }
  return command;
}

function message(body: string): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: 'owner@c.us',
    authorWid: 'owner@c.us',
    senderWid: 'owner@c.us',
    fromMe: false,
    timestamp: new Date('2026-06-10T00:00:00.000Z'),
    type: 'chat',
    body,
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'private'
  };
}
