import { describe, expect, it, vi } from 'vitest';
import { registerChatArchiveCommands } from '../src/adminBot/commands/chatArchiveCommands';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { MockTransportAdapter, type NormalizedMessage } from '../src/platform/transport/transportTypes';

describe('chat archive commands', () => {
  it('sends export documents through the same readable-chat access path', async () => {
    const transport = new MockTransportAdapter();
    const router = new CommandRouter({ authorize: async () => ({ allowed: true }) } as never);
    const services = {
      runtimeConfig: { chatArchivePolicy: vi.fn(async () => ({ communityMemberAccess: true })) },
      config: {},
      access: { readableChatsForActor: vi.fn(async () => ({ kind: 'some', chatIds: ['group@g.us'] })) },
      archive: {
        listChats: vi.fn(async () => [{
          chatId: 'group@g.us',
          chatDisplayName: 'Launch Group',
          context: 'group',
          archivedMessageCount: 12,
          retired: true
        }])
      },
      exporter: {
        exportChat: vi.fn(async () => ({
          filename: 'launch-group-archive.html',
          mimeType: 'text/html; charset=utf-8',
          buffer: Buffer.from('<html>archive</html>'),
          messageCount: 12,
          chatTitle: 'Launch Group',
          format: 'html'
        }))
      }
    };
    registerChatArchiveCommands(router, services as never);

    const result = await route(router, transport, '/archive export --chat "Launch Group" --since 2026-06-01 --until 2026-06-02');

    expect(result.response).toMatchObject({
      kind: 'text',
      text: 'Sent launch-group-archive.html (12 archived messages).'
    });
    expect(services.exporter.exportChat).toHaveBeenCalledWith(expect.objectContaining({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      policy: { communityMemberAccess: true },
      format: 'html',
      since: new Date('2026-06-01T00:00:00.000Z'),
      until: new Date('2026-06-03T00:00:00.000Z')
    }));
    expect(transport.sentMessages).toEqual([
      {
        chatId: 'member@c.us',
        kind: 'document',
        payload: { filename: 'launch-group-archive.html', mimeType: 'text/html; charset=utf-8' }
      }
    ]);
  });

  it('returns clear archive errors instead of the generic command failure', async () => {
    const router = new CommandRouter({ authorize: async () => ({ allowed: true }) } as never);
    registerChatArchiveCommands(router, {
      runtimeConfig: { chatArchivePolicy: vi.fn(async () => ({})) },
      config: {},
      access: { readableChatsForActor: vi.fn(async () => ({ kind: 'some', chatIds: [] })) },
      archive: { listChats: vi.fn(async () => []) },
      exporter: { exportChat: vi.fn() }
    } as never);

    await expect(route(router, new MockTransportAdapter(), '/archive export --chat Missing')).resolves.toMatchObject({
      response: { kind: 'text', text: 'No readable archived chat matched that name. Use /archive chats to list available archived chats.' }
    });
  });
});

async function route(router: CommandRouter, transport: MockTransportAdapter, body: string) {
  const command = parseCommand(body);
  if (!command) throw new Error(`Failed to parse command: ${body}`);
  return router.route({
    message: message(body),
    command,
    transport,
    actor: {
      wid: 'member@c.us',
      aliases: ['member@c.us'],
      fromMe: false
    }
  });
}

function message(body: string): NormalizedMessage {
  return {
    id: 'msg-1',
    chatId: 'member@c.us',
    authorWid: 'member@c.us',
    senderWid: 'member@c.us',
    fromMe: false,
    timestamp: new Date('2026-06-12T10:00:00.000Z'),
    type: 'chat',
    body,
    hasMedia: false,
    links: [],
    mentionedWids: [],
    context: 'private'
  };
}
