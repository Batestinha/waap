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
      access: {
        readableChatsForActor: vi.fn(async () => ({ kind: 'some', chatIds: ['group@g.us'] })),
        canReadChat: vi.fn(async () => true)
      },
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
          filename: 'launch-group-archive.pdf',
          mimeType: 'application/pdf',
          buffer: Buffer.from('%PDF-archive'),
          messageCount: 12,
          chatTitle: 'Launch Group',
          format: 'pdf'
        }))
      }
    };
    registerChatArchiveCommands(router, services as never);

    const result = await route(router, transport, '/archive export --chat "Launch Group" --since 2026-06-01 --until 2026-06-02');

    expect(result.response).toMatchObject({
      kind: 'text',
      text: 'Sent launch-group-archive.pdf (12 archived messages).'
    });
    expect(services.exporter.exportChat).toHaveBeenCalledWith(expect.objectContaining({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      policy: { communityMemberAccess: true },
      format: 'pdf',
      since: new Date('2026-06-01T00:00:00.000Z'),
      until: new Date('2026-06-03T00:00:00.000Z')
    }));
    expect(transport.sentMessages).toEqual([
      {
        chatId: 'member@c.us',
        kind: 'document',
        payload: { filename: 'launch-group-archive.pdf', mimeType: 'application/pdf' }
      }
    ]);
  });

  it('returns clear archive errors instead of the generic command failure', async () => {
    const router = new CommandRouter({ authorize: async () => ({ allowed: true }) } as never);
    registerChatArchiveCommands(router, {
      runtimeConfig: { chatArchivePolicy: vi.fn(async () => ({})) },
      config: {},
      access: {
        readableChatsForActor: vi.fn(async () => ({ kind: 'some', chatIds: [] })),
        canReadChat: vi.fn(async () => false)
      },
      archive: { listChats: vi.fn(async () => []) },
      exporter: { exportChat: vi.fn() }
    } as never);

    await expect(route(router, new MockTransportAdapter(), '/archive export --chat Missing')).resolves.toMatchObject({
      response: { kind: 'text', text: 'No readable archived chat matched that name. Use /archive chats to list available archived chats.' }
    });
  });

  it('fetches history for the current group when the command is sent without a selector', async () => {
    const transport = new MockTransportAdapter();
    const router = new CommandRouter({ authorize: async () => ({ allowed: true }) } as never);
    const services = historyFetchServices({
      policy: { historyFetchAllArchivedGroups: true },
      target: { chatId: 'group@g.us', groupId: 'group-1', displayName: 'Launch Group', enrollmentStatus: 'ENROLLED', scopeIds: [] }
    });
    registerChatArchiveCommands(router, services as never);

    const result = await route(router, transport, '/history fetch', {
      chatId: 'group@g.us',
      context: 'group'
    });

    expect(result.response).toMatchObject({ kind: 'text', text: 'I sent the archive response privately.' });
    expect(services.archive.replayChatHistoryIfEligible).toHaveBeenCalledWith(
      transport,
      'group@g.us',
      expect.objectContaining({ historyFetchAllArchivedGroups: true, archiveAllManagedGroups: true }),
      {}
    );
    expect(transport.sentMessages).toMatchObject([{
      chatId: 'member@c.us',
      kind: 'text',
      payload: { text: 'History fetch for Launch Group: fetched=5 considered=5 archived=4 skipped=1. skippedReasons=command-message=1' }
    }]);
  });

  it('fetches history for an explicit group id', async () => {
    const transport = new MockTransportAdapter();
    const router = new CommandRouter({ authorize: async () => ({ allowed: true }) } as never);
    const services = historyFetchServices({
      policy: { historyFetchAllArchivedGroups: true },
      target: { chatId: 'group@g.us', groupId: 'group-1', displayName: 'Launch Group', enrollmentStatus: 'ENROLLED', scopeIds: [] }
    });
    registerChatArchiveCommands(router, services as never);

    await route(router, transport, '/history fetch group@g.us');

    expect(services.archive.resolveGroupContext).toHaveBeenCalledWith('group@g.us');
    expect(services.archive.listGroupContexts).not.toHaveBeenCalled();
    expect(services.archive.replayChatHistoryIfEligible).toHaveBeenCalledWith(
      transport,
      'group@g.us',
      expect.objectContaining({ archiveAllManagedGroups: true }),
      {}
    );
  });

  it('fetches history by display name through a scope-level toggle when the global toggle is off', async () => {
    const transport = new MockTransportAdapter();
    const router = new CommandRouter({ authorize: async () => ({ allowed: true }) } as never);
    const services = historyFetchServices({
      policy: {
        historyFetchAllArchivedGroups: false,
        scopePolicies: {
          parent: { historyFetchEnabled: true },
          child: { historyFetchEnabled: false }
        }
      },
      target: { chatId: 'group@g.us', groupId: 'group-1', displayName: 'Launch Group', enrollmentStatus: 'ENROLLED', scopeIds: ['parent', 'child'] },
      resolveExact: false
    });
    registerChatArchiveCommands(router, services as never);

    const result = await route(router, transport, '/history fetch Launch Group --limit 25 --since 2026-06-01');

    expect(result.response).toMatchObject({
      kind: 'text',
      text: 'History fetch for Launch Group: fetched=5 considered=5 archived=4 skipped=1. skippedReasons=command-message=1'
    });
    expect(services.archive.replayChatHistoryIfEligible).toHaveBeenCalledWith(
      transport,
      'group@g.us',
      expect.objectContaining({
        archiveAllManagedGroups: false,
        scopeIds: ['parent']
      }),
      expect.objectContaining({
        limit: 25,
        since: new Date('2026-06-01T00:00:00.000Z')
      })
    );
  });

  it('does not fetch history when neither the global nor matching scope toggle is enabled', async () => {
    const transport = new MockTransportAdapter();
    const router = new CommandRouter({ authorize: async () => ({ allowed: true }) } as never);
    const services = historyFetchServices({
      policy: {
        historyFetchAllArchivedGroups: false,
        scopePolicies: { other: { historyFetchEnabled: true } }
      },
      target: { chatId: 'group@g.us', groupId: 'group-1', displayName: 'Launch Group', enrollmentStatus: 'ENROLLED', scopeIds: ['child'] }
    });
    registerChatArchiveCommands(router, services as never);

    await expect(route(router, transport, '/history fetch group@g.us')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'History fetch is disabled for that group. Enable the global history-fetch toggle or enable it for one of the group scopes.'
      }
    });
    expect(services.archive.replayChatHistoryIfEligible).not.toHaveBeenCalled();
  });
});

function historyFetchServices(input: {
  policy: Record<string, unknown>;
  target: {
    chatId: string;
    groupId: string;
    displayName: string;
    enrollmentStatus: string;
    scopeIds: string[];
  };
  resolveExact?: boolean | undefined;
}) {
  const replayResult = {
    chatId: input.target.chatId,
    fetched: 5,
    considered: 5,
    archived: 4,
    skipped: 1,
    skippedReasons: { 'command-message': 1 }
  };
  return {
    runtimeConfig: { chatArchivePolicy: vi.fn(async () => input.policy) },
    config: {},
    access: {
      readableChatsForActor: vi.fn(async () => ({ kind: 'all', reason: 'bot-admin' })),
      canReadChat: vi.fn(async () => true)
    },
    archive: {
      listChats: vi.fn(async () => []),
      resolveGroupContext: vi.fn(async (selector: string) => (input.resolveExact === false || selector !== input.target.chatId ? null : input.target)),
      listGroupContexts: vi.fn(async () => [input.target]),
      replayChatHistoryIfEligible: vi.fn(async () => replayResult)
    },
    exporter: { exportChat: vi.fn() }
  };
}

async function route(
  router: CommandRouter,
  transport: MockTransportAdapter,
  body: string,
  overrides: Partial<NormalizedMessage> = {}
) {
  const command = parseCommand(body);
  if (!command) throw new Error(`Failed to parse command: ${body}`);
  return router.route({
    message: message(body, overrides),
    command,
    transport,
    actor: {
      wid: 'member@c.us',
      aliases: ['member@c.us'],
      fromMe: false
    }
  });
}

function message(body: string, overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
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
    context: 'private',
    ...overrides
  };
}
