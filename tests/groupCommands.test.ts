import { describe, expect, it, vi } from 'vitest';
import { registerGroupCommands } from '../src/adminBot/commands/groupCommands';
import type { GroupManager } from '../src/platform/governance/groups/groupManager';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { testMessageActor } from './identityAddressTestDouble';

const TARGET_GROUP_ID = '120363427548927966@g.us';

describe('group management commands', () => {
  it('registers only group diagnostics and local registry recovery commands', () => {
    const { router } = createHarness();
    const commands = router.listCommands().filter((command) => command.namespace === 'gm');

    expect(commands.map((command) => command.subcommand).sort()).toEqual([
      'health', 'ignore', 'ignored', 'leave', 'restore', 'status', 'unignore'
    ]);
    expect(commands.find((command) => command.subcommand === 'leave')?.metadata.invocation).toBe('either');
    expect(commands.find((command) => command.subcommand === 'health')?.metadata.invocation).toBe('either');
  });

  it('marks an explicit group chat id as left from private chat', async () => {
    const { router, markLeft } = createHarness();

    await expect(route(router, `/gm leave ${TARGET_GROUP_ID}`, privateMessage()))
      .resolves.toMatchObject({
        handled: true,
        response: {
          kind: 'text',
          text: 'Group marked LEFT. Adapter leave is intentionally not automatic in the MVP.'
        }
      });

    expect(markLeft).toHaveBeenCalledWith(TARGET_GROUP_ID);
  });

  it('rejects non-group chat ids for targeted leave', async () => {
    const { router, markLeft } = createHarness();

    await expect(route(router, '/gm leave admin@c.us', privateMessage()))
      .resolves.toMatchObject({
        handled: true,
        response: {
          kind: 'text',
          text: 'Usage: pass a WhatsApp group chat id like 120363000000000000@g.us.'
        }
      });

    expect(markLeft).not.toHaveBeenCalled();
  });

  it('checks health for an explicit group chat id from private chat', async () => {
    const { router, health } = createHarness();
    const transport = new MockTransportAdapter();

    await expect(route(router, `/gm health ${TARGET_GROUP_ID}`, privateMessage(), transport))
      .resolves.toMatchObject({
        handled: true,
        response: {
          kind: 'text',
          text: 'healthy'
        }
      });

    expect(health).toHaveBeenCalledWith(TARGET_GROUP_ID, transport);
  });
});

function createHarness() {
  const markLeft = vi.fn(async () => undefined);
  const health = vi.fn(async () => 'healthy');
  const router = new CommandRouter({
    authorize: async () => ({ allowed: true }),
    enforceRateLimit: async (_context: unknown, _metadata: unknown, decision: unknown) => decision
  } as never);

  registerGroupCommands(router, { markLeft, health } as unknown as GroupManager);

  return { router, markLeft, health };
}

async function route(
  router: CommandRouter,
  body: string,
  message: NormalizedMessage,
  transport = new MockTransportAdapter()
) {
  const command = parseCommand(body);
  if (!command) {
    throw new Error('expected command');
  }

  return router.route({
    message: { ...message, body },
    command,
    transport,
    actor: testMessageActor(message.senderWid, [message.senderWid], { fromMe: message.fromMe })
  });
}

function privateMessage(): NormalizedMessage {
  return message({
    body: '',
    chatId: 'admin@c.us',
    context: 'private'
  });
}

function message(input: { body: string; chatId: string; context: 'private' | 'group' }): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: input.chatId,
    authorWid: 'admin@c.us',
    senderWid: 'admin@c.us',
    fromMe: false,
    timestamp: new Date('2026-06-10T00:00:00.000Z'),
    type: 'chat',
    body: input.body,
    hasMedia: false,
    links: [],
    mentions: [],
    context: input.context
  };
}
