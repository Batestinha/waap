import { describe, expect, it, vi } from 'vitest';
import { createChatArchiveGroupUrlResolver } from '../src/platform/chatArchive/chatArchiveGroupUrl';

function harness(chat: { id: string; groupId: string | null } | null = { id: 'archive-chat', groupId: 'group' }, scope: { id: string } | null = { id: 'workspace' }) {
  const db = { waChat: { findFirst: vi.fn(async () => chat) }, unit: { findMany: vi.fn(async (args: { select: { chats: { where: { chatId: string } } } }) => scope ? [{ ...scope, name: 'Unit', chats: [args.select.chats.where] }] : []) },
    groupRegistry: { findMany: vi.fn(async (args: { where: { chatId: { in: string[] } } }) => args.where.chatId.in.map(chatId => ({ chatId, chatProfiles: [{ botProfile: { pluginInstances: [{ id: 'enabled' }] } }] }))) } };
  const resolve = createChatArchiveGroupUrlResolver({ db: db as never,
    runtimeBindingId: 'runtime', whatsAppAccountId: 'account', publicUrl: 'https://archive.example.test', allowedScopeIds: ['workspace'], scopePluginId: () => 'official.chat-archive' });
  return { db, resolve };
}

describe('group archive links', () => {
  it('uses the internal chat ID and a connected, allowlisted scope for the current account', async () => {
    const { db, resolve } = harness();
    expect(await resolve('source@g.us')).toBe('https://archive.example.test/?chatId=archive-chat&workspace=scope%3Aworkspace');
    expect(db.waChat.findFirst).toHaveBeenCalledWith(expect.objectContaining({
      where: { runtimeBindingId: 'runtime', chatId: 'source@g.us', context: 'GROUP' }
    }));
    expect(db.unit.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ['workspace'] }, whatsAppAccountId: 'account', kind: { not: 'ACCOUNT' } } }));
  });
  it('does not invent a link for missing chats, unlinked groups or unavailable workspaces', async () => {
    expect(await harness(null).resolve('missing@g.us')).toBeUndefined();
    expect(await harness({ id: 'chat', groupId: null }).resolve('unlinked@g.us')).toBeUndefined();
    expect(await harness(undefined, null).resolve('unpublished@g.us')).toBeUndefined();
  });
  it('encodes both identifiers as query values', async () => {
    const url = new URL((await harness({ id: 'chat&another=1', groupId: 'group' }, { id: 'scope/#?' }).resolve('group@g.us'))!);
    expect([...url.searchParams.keys()]).toEqual(['chatId', 'workspace']);
    expect(url.searchParams.get('chatId')).toBe('chat&another=1');
    expect(url.searchParams.get('workspace')).toBe('scope:scope/#?');
  });
});
