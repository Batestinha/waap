import { describe, expect, it, vi } from 'vitest';
import { registerAccountCommands } from '../src/adminBot/commands/accountCommands';
import { ACCESS_INVENTORY_HEADER, type AccountManager } from '../src/platform/governance/accounts/accountManager';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { testMessageActor } from './identityAddressTestDouble';

describe('account manager commands', () => {
  it('lists the full access inventory when /am list has no arguments', async () => {
    const accountManager = {
      listKnownAccounts: vi.fn(async () => [
        'Alice|alice-device@lid|bot_admin|bot_admin',
        'Bob|bob-device@lid|bot_group|group_member'
      ])
    } as unknown as AccountManager;
    const router = new CommandRouter({
      authorize: async () => ({ allowed: true, scopeId: 'scope-1' })
    } as never);
    registerAccountCommands(router, accountManager);

    const command = parseCommand('/am list');
    if (!command) {
      throw new Error('expected command');
    }

    await expect(router.route({
      message: message('/am list'),
      command,
      transport: new MockTransportAdapter(),
      actor: testMessageActor('admin@c.us')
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
    expect(accountManager.listKnownAccounts).toHaveBeenCalledOnce();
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
    links: [],
    mentions: [],
    context: 'private'
  };
}
