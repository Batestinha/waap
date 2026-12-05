import { describe, expect, it, vi } from 'vitest';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { registerPluginCommands } from '../src/adminBot/commands/pluginCommands';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { testMessageActor } from './identityAddressTestDouble';

describe('plugin commands', () => {
  it('keeps /plugin explain as the manifest explanation command', async () => {
    const plugins = {
      explain: vi.fn(() => 'explain output')
    };
    const router = new CommandRouter({
      authorize: async () => ({ allowed: true })
    } as never);

    registerPluginCommands(router, plugins as never, {} as never);

    const result = await router.route({
      message: message('/plugin explain test.plugin'),
      command: requiredCommand('/plugin explain test.plugin'),
      transport: new MockTransportAdapter(),
      actor: testActor()
    });

    expect(result.response).toEqual({ kind: 'text', text: 'explain output' });
    expect(plugins.explain).toHaveBeenCalledWith('test.plugin');
  });
});

function testActor() {
  return testMessageActor('owner@c.us');
}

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
