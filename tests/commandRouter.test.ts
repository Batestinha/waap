import { describe, expect, it } from 'vitest';
import { CommandRouter } from '../src/router/commandRouter';
import { parseCommand } from '../src/router/commandParser';
import { MockTransportAdapter, type NormalizedMessage } from '../src/wa/transportTypes';

describe('CommandRouter', () => {
  it('turns handler exceptions into command responses', async () => {
    const router = new CommandRouter({
      authorize: async () => ({ allowed: true })
    } as never);
    router.register('boom', '*', async () => {
      throw new Error('handler failed');
    });
    const command = parseCommand('/boom');
    if (!command) {
      throw new Error('expected command');
    }

    await expect(router.route({
      message: message('/boom'),
      command,
      transport: new MockTransportAdapter()
    })).resolves.toMatchObject({
      handled: true,
      response: {
        kind: 'text',
        text: 'Command failed. Check the bot logs for details.'
      }
    });
  });
});

function message(body: string): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: 'user@c.us',
    authorWid: 'user@c.us',
    senderWid: 'user@c.us',
    fromMe: false,
    timestamp: new Date('2026-06-10T00:00:00.000Z'),
    type: 'chat',
    body,
    hasMedia: false,
    mentionedWids: [],
    context: 'private'
  };
}
