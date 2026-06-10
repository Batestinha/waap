import { describe, expect, it, vi } from 'vitest';
import { registerAccessCommands } from '../src/core/accessManager/commands';
import { ACCESS_INVENTORY_HEADER, type AccessManager } from '../src/core/accessManager/accessManager';
import { CommandRouter } from '../src/router/commandRouter';
import { parseCommand } from '../src/router/commandParser';
import { MockTransportAdapter, type NormalizedMessage } from '../src/wa/transportTypes';

describe('access commands', () => {
  it('lists the full access inventory when /am list has no arguments', async () => {
    const accessManager = {
      listKnownAccounts: vi.fn(async () => [
        'Alice|alice-device@lid|bot_admin|bot_admin',
        'Bob|bob-device@lid|bot_group|group_member'
      ])
    } as unknown as AccessManager;
    const router = new CommandRouter({
      authorize: async () => ({ allowed: true, scopeId: 'scope-1' })
    } as never);
    registerAccessCommands(router, accessManager);

    const command = parseCommand('/am list');
    if (!command) {
      throw new Error('expected command');
    }

    await expect(router.route({
      message: message('/am list'),
      command,
      transport: new MockTransportAdapter(),
      actor: { wid: 'admin@c.us', aliases: ['admin@c.us'], fromMe: false }
    })).resolves.toMatchObject({
      handled: true,
      response: {
        kind: 'text',
        text: [
          ACCESS_INVENTORY_HEADER,
          'Alice|alice-device@lid|bot_admin|bot_admin',
          'Bob|bob-device@lid|bot_group|group_member'
        ].join('\n')
      }
    });
    expect(accessManager.listKnownAccounts).toHaveBeenCalledOnce();
  });
});

function message(body: string): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: 'admin@c.us',
    authorWid: 'admin@c.us',
    senderWid: 'admin@c.us',
    fromMe: false,
    timestamp: new Date('2026-06-10T00:00:00.000Z'),
    type: 'chat',
    body,
    hasMedia: false,
    mentionedWids: [],
    context: 'private'
  };
}
