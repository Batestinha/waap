import { z } from 'zod';
import { describe, expect, it, vi } from 'vitest';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { registerPluginCommands } from '../src/adminBot/commands/pluginCommands';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import type { PluginManifest } from '../src/platform/pluginRuntime/manifest';
import { identityAddressResolution } from './identityAddressTestDouble';

const TEST_MANIFEST: PluginManifest = {
  pluginId: 'test.plugin',
  kind: 'managed_group',
  version: '1.0.0',
  coreApiRange: '>=0.1.0',
  messageNamespace: 'test.plugin',
  descriptionKey: 'description',
  defaultMessages: {
    description: 'Test plugin.'
  },
  commands: ['/test run'],
  requiredPermissions: [],
  requiredBotCapabilities: [],
  configSchema: z.object({}).strict(),
  dangerousActions: [],
  backgroundJobs: [],
  cancellation: { workflows: [] }
};

describe('plugin commands', () => {
  it('runs manifest checks for /plugin test instead of duplicating explain', async () => {
    const plugins = {
      listManifests: vi.fn(() => [TEST_MANIFEST]),
      explain: vi.fn(() => 'explain output')
    };
    const router = new CommandRouter({
      authorize: async () => ({ allowed: true })
    } as never);

    registerPluginCommands(router, plugins as never, {} as never);

    const result = await router.route({
      message: message('/plugin test test.plugin'),
      command: requiredCommand('/plugin test test.plugin'),
      transport: new MockTransportAdapter(),
      actor: testActor()
    });

    expect(result.response).toEqual({
      kind: 'text',
      text: 'Plugin test.plugin@1.0.0 passed manifest and default config checks.'
    });
    expect(plugins.explain).not.toHaveBeenCalled();
  });

  it('keeps /plugin explain as the manifest explanation command', async () => {
    const plugins = {
      listManifests: vi.fn(() => [TEST_MANIFEST]),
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
  return {
    wid: 'owner@c.us',
    aliases: ['owner@c.us'],
    identityAddress: identityAddressResolution('owner@c.us'),
    fromMe: false
  };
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
