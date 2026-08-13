import { describe, expect, it, vi } from 'vitest';
import { registerChatArchiveCommands } from '../src/adminBot/commands/chatArchiveCommands';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { executeParsedCommand } from '../src/adminBot/router/replyRouter';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { testMessageActor } from './identityAddressTestDouble';

describe('chat archive commands', () => {
  it('sends a privately requested export to the invoking private chat', async () => {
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

  it('exports the current group into that group without a private fallback', async () => {
    const transport = new MockTransportAdapter();
    const router = new CommandRouter({ authorize: async () => ({ allowed: true }) } as never);
    const services = archiveExportServices({
      readable: { kind: 'some', chatIds: ['group@g.us', 'other@g.us'] },
      chats: [archiveChat('group@g.us', 'Launch Group')],
      document: archiveDocument('launch-group-archive.html', 'text/html; charset=utf-8', 'html')
    });
    registerChatArchiveCommands(router, services as never);

    const result = await route(router, transport, '/archive export --format html', {
      chatId: 'group@g.us',
      context: 'group'
    });

    expect(result.response).toMatchObject({
      kind: 'text',
      text: 'Sent launch-group-archive.html (12 archived messages).'
    });
    expect(services.archive.listChats).toHaveBeenCalledWith({ chatIds: ['group@g.us'] });
    expect(services.exporter.exportChat).toHaveBeenCalledWith(expect.objectContaining({
      actorWid: 'member@c.us',
      chatId: 'group@g.us',
      format: 'html'
    }));
    expect(transport.sentMessages).toEqual([{
      chatId: 'group@g.us',
      kind: 'document',
      payload: { filename: 'launch-group-archive.html', mimeType: 'text/html; charset=utf-8' }
    }]);
  });

  it('rejects another archive target from a group before rendering or sending', async () => {
    const transport = new MockTransportAdapter();
    const router = new CommandRouter({ authorize: async () => ({ allowed: true }) } as never);
    const services = archiveExportServices({
      readable: { kind: 'some', chatIds: ['group@g.us', 'other@g.us'] },
      chats: [archiveChat('group@g.us', 'Launch Group')]
    });
    registerChatArchiveCommands(router, services as never);

    const result = await route(router, transport, '/archive export --chat "Other Group"', {
      chatId: 'group@g.us',
      context: 'group'
    });

    expect(result.response).toMatchObject({
      kind: 'text',
      text: 'A group archive command can only target this group. Run it in the target group or use a private chat.'
    });
    expect(services.archive.listChats).toHaveBeenCalledWith({ chatIds: ['group@g.us'] });
    expect(services.exporter.exportChat).not.toHaveBeenCalled();
    expect(transport.sentMessages).toEqual([]);
  });

  it('does not treat a partial current-group name as an explicit target match', async () => {
    const transport = new MockTransportAdapter();
    const router = new CommandRouter({ authorize: async () => ({ allowed: true }) } as never);
    const services = archiveExportServices({
      readable: { kind: 'all', reason: 'bot-admin' },
      chats: [archiveChat('group@g.us', 'Launch Group Staff')]
    });
    registerChatArchiveCommands(router, services as never);

    const result = await route(router, transport, '/archive export --chat "Launch Group"', {
      chatId: 'group@g.us',
      context: 'group'
    });

    expect(result.response).toMatchObject({
      kind: 'text',
      text: 'A group archive command can only target this group. Run it in the target group or use a private chat.'
    });
    expect(services.exporter.exportChat).not.toHaveBeenCalled();
    expect(transport.sentMessages).toEqual([]);
  });

  it('does not fall back to another readable archive when the current group is unreadable', async () => {
    const transport = new MockTransportAdapter();
    const router = new CommandRouter({ authorize: async () => ({ allowed: true }) } as never);
    const services = archiveExportServices({
      readable: { kind: 'some', chatIds: ['other@g.us'] },
      chats: [archiveChat('other@g.us', 'Other Group')]
    });
    registerChatArchiveCommands(router, services as never);

    const result = await route(router, transport, '/archive export', {
      chatId: 'group@g.us',
      context: 'group'
    });

    expect(result.response).toMatchObject({
      kind: 'text',
      text: 'This group does not have an archive available to you.'
    });
    expect(services.archive.listChats).not.toHaveBeenCalled();
    expect(services.exporter.exportChat).not.toHaveBeenCalled();
    expect(transport.sentMessages).toEqual([]);
  });

  it('dispatches the group export document and completion response only in the invoking group', async () => {
    const transport = new MockTransportAdapter();
    const router = new CommandRouter({ authorize: async () => ({ allowed: true }) } as never);
    const services = archiveExportServices({
      readable: { kind: 'all', reason: 'bot-admin' },
      chats: [archiveChat('group@g.us', 'Launch Group')]
    });
    registerChatArchiveCommands(router, services as never);
    const body = '/archive export';
    const command = parseCommand(body);
    if (!command) throw new Error(`Failed to parse command: ${body}`);
    const sourceMessage = message(body, { chatId: 'group@g.us', context: 'group' });

    await executeParsedCommand({
      message: sourceMessage,
      command,
      commandRouter: router,
      transport,
      actor: testMessageActor('member@c.us')
    });

    expect(transport.sentMessages).toEqual([
      {
        chatId: 'group@g.us',
        kind: 'document',
        payload: { filename: 'launch-group-archive.pdf', mimeType: 'application/pdf' }
      },
      {
        chatId: 'group@g.us',
        kind: 'text',
        payload: {
          text: 'Sent launch-group-archive.pdf (12 archived messages).',
          options: expect.objectContaining({
            quotePolicy: expect.objectContaining({ mode: 'required', sourceChatId: 'group@g.us' })
          })
        }
      }
    ]);
  });

  it('declares same-chat and one-format-per-command assistant semantics', () => {
    const router = new CommandRouter({ authorize: async () => ({ allowed: true }) } as never);
    registerChatArchiveCommands(router, archiveExportServices() as never);

    const command = router.listCommands().find((candidate) =>
      candidate.namespace === 'archive' && candidate.subcommand === 'export');

    expect(command?.metadata).toMatchObject({
      conversation: 'same_chat',
      help: {
        usage: '/archive export [--chat chatName] [--format pdf|html|txt|json] [--since YYYY-MM-DD] [--until YYYY-MM-DD]'
      },
      assistant: {
        executable: true,
        requiresConfirmation: false
      }
    });
    expect(command?.metadata.assistant?.summary).toContain('send the document to the invoking chat');
    expect(command?.metadata.assistant?.summary).toContain('same tool-call turn');
  });

  it('limits group archive listings and searches to the invoking group', async () => {
    const transport = new MockTransportAdapter();
    const router = new CommandRouter({ authorize: async () => ({ allowed: true }) } as never);
    const listChats = vi.fn(async () => [archiveChat('group@g.us', 'Launch Group')]);
    const search = vi.fn(async () => [{
      chatId: 'group@g.us',
      chatDisplayName: 'Launch Group',
      timestamp: new Date('2026-06-12T09:00:00.000Z'),
      authorWid: 'member@c.us',
      authorDisplayName: 'Member',
      bodyText: 'launch notes'
    }]);
    const services = {
      runtimeConfig: { chatArchivePolicy: vi.fn(async () => ({})) },
      config: {},
      access: {
        readableChatsForActor: vi.fn(async () => ({ kind: 'all', reason: 'bot-admin' })),
        canReadChat: vi.fn(async () => true)
      },
      archive: { listChats, search },
      exporter: { exportChat: vi.fn() }
    };
    registerChatArchiveCommands(router, services as never);

    const listResult = await route(router, transport, '/archive chats', {
      chatId: 'group@g.us',
      context: 'group'
    });
    const searchResult = await route(router, transport, '/archive search launch', {
      chatId: 'group@g.us',
      context: 'group'
    });
    const crossGroupSearchResult = await route(router, transport, '/archive search --chat "Other Group" launch', {
      chatId: 'group@g.us',
      context: 'group'
    });

    expect(listResult.response).toMatchObject({ kind: 'text', text: expect.stringContaining('Launch Group') });
    expect(searchResult.response).toMatchObject({ kind: 'text', text: expect.stringContaining('launch notes') });
    expect(crossGroupSearchResult.response).toMatchObject({
      kind: 'text',
      text: 'A group archive command can only target this group. Run it in the target group or use a private chat.'
    });
    expect(listChats).toHaveBeenNthCalledWith(1, { chatIds: ['group@g.us'] });
    expect(listChats).toHaveBeenNthCalledWith(2, { chatIds: ['group@g.us'] });
    expect(listChats).toHaveBeenNthCalledWith(3, { chatIds: ['group@g.us'] });
    expect(search).toHaveBeenCalledWith(expect.objectContaining({ chatIds: ['group@g.us'] }));
    expect(search).toHaveBeenCalledTimes(1);
    expect(transport.sentMessages).toEqual([]);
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

    expect(result.response).toMatchObject({
      kind: 'text',
      text: 'History fetch for Launch Group: fetched=5 considered=5 archived=4 skipped=1. skippedReasons=command-message=1'
    });
    expect(services.archive.replayChatHistoryIfEligible).toHaveBeenCalledWith(
      transport,
      'group@g.us',
      expect.objectContaining({ historyFetchAllArchivedGroups: true, archiveAllManagedGroups: true }),
      {}
    );
    expect(transport.sentMessages).toEqual([]);
  });

  it('does not fetch another group history from a group invocation', async () => {
    const transport = new MockTransportAdapter();
    const router = new CommandRouter({ authorize: async () => ({ allowed: true }) } as never);
    const services = historyFetchServices({
      policy: { historyFetchAllArchivedGroups: true },
      target: { chatId: 'group@g.us', groupId: 'group-1', displayName: 'Launch Group', enrollmentStatus: 'ENROLLED', scopeIds: [] }
    });
    registerChatArchiveCommands(router, services as never);

    const result = await route(router, transport, '/history fetch Other Group', {
      chatId: 'group@g.us',
      context: 'group'
    });

    expect(result.response).toMatchObject({
      kind: 'text',
      text: 'A group archive command can only target this group. Run it in the target group or use a private chat.'
    });
    expect(services.archive.resolveGroupContext).toHaveBeenCalledWith('group@g.us');
    expect(services.archive.listGroupContexts).not.toHaveBeenCalled();
    expect(services.archive.replayChatHistoryIfEligible).not.toHaveBeenCalled();
    expect(transport.sentMessages).toEqual([]);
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

function archiveExportServices(input: {
  readable?: { kind: 'some'; chatIds: string[] } | { kind: 'all'; reason: string };
  chats?: ReturnType<typeof archiveChat>[];
  document?: ReturnType<typeof archiveDocument>;
} = {}) {
  return {
    runtimeConfig: { chatArchivePolicy: vi.fn(async () => ({ communityMemberAccess: true })) },
    config: {},
    access: {
      readableChatsForActor: vi.fn(async () => input.readable ?? ({ kind: 'some', chatIds: ['group@g.us'] } as const)),
      canReadChat: vi.fn(async () => true)
    },
    archive: {
      listChats: vi.fn(async () => input.chats ?? [archiveChat('group@g.us', 'Launch Group')])
    },
    exporter: {
      exportChat: vi.fn(async () => input.document ?? archiveDocument(
        'launch-group-archive.pdf',
        'application/pdf',
        'pdf'
      ))
    }
  };
}

function archiveChat(chatId: string, chatDisplayName: string) {
  return {
    chatId,
    chatDisplayName,
    context: 'group' as const,
    archivedMessageCount: 12,
    retired: false
  };
}

function archiveDocument(filename: string, mimeType: string, format: 'pdf' | 'html' | 'txt' | 'json') {
  return {
    filename,
    mimeType,
    buffer: Buffer.from(`${format}-archive`),
    messageCount: 12,
    chatTitle: 'Launch Group',
    format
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
    actor: testMessageActor('member@c.us')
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
    mentions: [],
    context: 'private',
    ...overrides
  };
}
