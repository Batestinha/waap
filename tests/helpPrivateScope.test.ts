import { describe, expect, it, vi } from 'vitest';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { HelpCommand } from '../src/adminBot/router/help';
import { PrivateManagedTargetResolver } from '../src/adminBot/router/privateManagedTargetResolver';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';

describe('private scoped help target selection', () => {
  it('keeps deterministic core help available with zero managed targets', async () => {
    const helper = helpFixture([]);
    const result = await helper.command.handle(context(['status']));
    expect(result.response).toMatchObject({ kind: 'text', text: expect.stringContaining('Usage: /status') });
  });

  it('automatically uses one human-readable managed target', async () => {
    const helper = helpFixture([
      group('family', 'family@g.us', 'Family Dinner', 'scope-family')
    ]);
    const result = await helper.command.handle(context(['status']));
    expect(result.response).toMatchObject({ kind: 'text', text: expect.stringContaining('Usage: /status') });
    expect(helper.scopes.resolveGroupScopes).toHaveBeenCalledWith('family@g.us');
  });

  it('defers multiple scopes to the shared private target flow and preserves the help query on resume', async () => {
    const helper = helpFixture([
      group('announcements', 'announcements@g.us', 'Announcements', 'scope-community', 'community@g.us'),
      group('community', 'community@g.us', 'Neighbourhood', 'scope-community'),
      group('work', 'work@g.us', 'Work Team', 'scope-work')
    ], ['announcements', 'work']);

    const ambiguous = await helper.command.handle(context(['status']));
    expect(ambiguous).toMatchObject({
      handled: true,
      response: { kind: 'none' },
      privateManagedTargetSelection: {
        choices: [
          { label: 'Neighbourhood' },
          { label: 'Work Team' }
        ]
      }
    });

    const selectedFromPoll = await helper.command.handle(context(
      ['status'],
      ambiguous.privateManagedTargetSelection?.choices[0]?.id
    ));
    expect(selectedFromPoll.response).toMatchObject({
      kind: 'text',
      text: expect.stringContaining('Usage: /status')
    });

    const selectedCommunity = await helper.command.handle(context(['Neighbourhood', 'status']));
    expect(selectedCommunity.response).toMatchObject({
      kind: 'text',
      text: expect.stringContaining('Usage: /status')
    });
    const selectedChildAlias = await helper.command.handle(context(['Announcements', 'status']));
    expect(selectedChildAlias.response).toMatchObject({
      kind: 'text',
      text: expect.stringContaining('Usage: /status')
    });
  });

  it('rejects a stale or forged private target selected outside the current caller catalog', async () => {
    const helper = helpFixture([
      group('family', 'family@g.us', 'Family Dinner', 'scope-family'),
      group('work', 'work@g.us', 'Work Team', 'scope-work')
    ]);

    const result = await helper.command.handle(context(['status'], 'scope-stale:stale@g.us'));

    expect(result.text).toBe('That managed group or community is no longer available.');
    expect(result.privateManagedTargetSelection).toBeUndefined();
  });

  it('lets a platform admin explicitly inspect a managed target by human name', async () => {
    const helper = helpFixture([
      group('family', 'family@g.us', 'Family Dinner', 'scope-family')
    ], undefined, ['bot_admin', 'group_member']);

    const platform = await helper.command.handle(context(['status']));
    expect(platform.response).toMatchObject({ kind: 'text', text: expect.stringContaining('Usage: /status') });

    helper.scopes.resolveGroupScopes.mockClear();
    const scoped = await helper.command.handle(context(['Family', 'Dinner', 'status']));
    expect(scoped.response).toMatchObject({ kind: 'text', text: expect.stringContaining('Usage: /status') });
    expect(helper.scopes.resolveGroupScopes).toHaveBeenCalledWith('family@g.us');
  });
});

interface GroupFixture {
  id: string;
  chatId: string;
  displayName: string;
  scopeId: string;
  linkedParentChatId?: string | undefined;
}

function helpFixture(
  groups: GroupFixture[],
  accessibleIds = groups.map((candidate) => candidate.id),
  accessPlanes: Array<'bot_admin' | 'group_member'> = ['group_member']
) {
  const byChatId = new Map(groups.map((candidate) => [candidate.chatId, candidate]));
  const db = {
    whatsAppSession: { findFirst: vi.fn(async () => null) },
    waIdentity: { findFirst: vi.fn(async () => null) },
    groupRegistry: {
      findUnique: vi.fn(async ({ where }: { where: { runtimeBindingId_chatId: { chatId: string } } }) => {
        const candidate = byChatId.get(where.runtimeBindingId_chatId.chatId);
        return candidate ? {
          id: candidate.id,
          chatId: candidate.chatId,
          displayName: candidate.displayName,
          communityMetadata: candidate.linkedParentChatId
            ? { linkedParentChatId: candidate.linkedParentChatId }
            : null
        } : null;
      })
    }
  };
  const access = {
    managedGroupTargetsForWids: vi.fn(async () => groups
      .filter((candidate) => accessibleIds.includes(candidate.id))
      .map((candidate) => ({
        groupId: candidate.id,
        groupWid: candidate.chatId,
        displayName: candidate.displayName
      }))),
    hasCurrentManagedGroupMembership: vi.fn(async () => true)
  };
  const scopes = {
    resolveGroupScopes: vi.fn(async (groupWid: string) => {
      const candidate = byChatId.get(groupWid);
      return candidate ? [{
        scopeId: candidate.scopeId,
        groupId: candidate.id,
        groupWid: candidate.chatId,
        groupDisplayName: candidate.displayName,
        managementMode: 'MANAGE' as const
      }] : [];
    })
  };
  const resolver = new PrivateManagedTargetResolver(db as never, access as never, scopes, 'runtime-1');
  const router = new CommandRouter({} as never);
  router.register('status', '*', {
    plane: 'system',
    interaction: 'either_same_chat',
    mutation: 'none',
    help: {
      familyKey: 'test.status.family',
      usage: '/status',
      descriptionKey: 'test.status.description'
    }
  }, async () => ({ handled: true }));
  const command = new HelpCommand(router, {
    db: db as never,
    access: access as never,
    knownAccounts: {
      classify: vi.fn(async () => ({
        known: true,
        type: 'bot_group',
        accessPlanes
      }))
    } as never,
    whatsAppAccountId: 'account-1',
    runtimeBindingId: 'runtime-1',
    privateManagedTargetResolver: resolver,
    explainPermission: async () => ({ allowed: false, reasons: [] }),
    hasCurrentManagedGroupMembership: async () => true
  });
  return { command, db, access, scopes };
}

function context(args: string[], privateManagedTargetId?: string) {
  return {
    message: message(),
    actor: { wid: 'person@c.us', aliases: ['person@lid', 'person@c.us'], fromMe: false },
    command: {
      namespace: 'help',
      args,
      rawArgs: args.join(' '),
      rawBody: ['/help', ...args].join(' '),
      mentions: []
    },
    transport: new MockTransportAdapter(),
    locale: 'en',
    t: translate,
    targets: {},
    remainingArgs: args,
    ...(privateManagedTargetId ? { privateManagedTargetId } : {})
  } as never;
}

function message(): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: 'person@c.us',
    authorWid: 'person@c.us',
    senderWid: 'person@c.us',
    fromMe: false,
    timestamp: new Date('2026-08-01T12:00:00.000Z'),
    type: 'chat',
    body: '/help',
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'private'
  };
}

function translate(key: string, params: Record<string, unknown> = {}): string {
  const messages: Record<string, string> = {
    'test.status.family': 'Status',
    'test.status.description': 'Show status.',
    'core.help.noneAvailable': 'No help.',
    'core.help.indexTitle': 'Help',
    'core.help.indexIntro': 'Features:',
    'core.help.fallbackTopicTitle': 'Commands',
    'core.help.fallbackTopicSummary': 'Commands.',
    'core.help.usageLabel': 'Usage',
    'core.help.instructionsLabel': 'Requirements',
    'core.help.examplesLabel': 'Examples',
    'core.help.dangerousLabel': 'dangerous',
    'core.help.confirmationLabel': 'confirmation required',
    'core.help.pageLabel': 'Page {page}/{pages}.',
    'core.help.nextPageRoot': 'Next {page}',
    'core.help.nextPagePath': 'Next {path} {page}',
    'core.help.matchesTitle': 'Matches {query}',
    'core.guard.privateManagedTargetUnavailable': 'That managed group or community is no longer available.'
  };
  return Object.entries(params).reduce(
    (text, [name, value]) => text.replaceAll(`{${name}}`, String(value)),
    messages[key] ?? key
  );
}

function group(
  id: string,
  chatId: string,
  displayName: string,
  scopeId: string,
  linkedParentChatId?: string
): GroupFixture {
  return { id, chatId, displayName, scopeId, ...(linkedParentChatId ? { linkedParentChatId } : {}) };
}
