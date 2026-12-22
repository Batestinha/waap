import type { AuthorizedArchivedStickerMedia } from '../src/platform/chatArchive/archivedStickerSend';
import { describe, expect, it, vi } from 'vitest';
import { createHash } from 'node:crypto';
import { chatArchiveWebRequestSchema } from '../src/platform/chatArchive/chatArchiveWebContracts';
import { ChatArchiveWebService } from '../src/platform/chatArchive/chatArchiveWebService';
import type { AccessConfinement } from '../src/platform/governance/access/accessRestrictionService';
const actor = { issuer: 'https://id.example/realms/topomare', subject: 'subject', topomareUserId: '2d6f9204-3713-4f98-8b7d-4d94762bde88' };
const request = (extra: object) => ({ schemaVersion: 1, actor, ...extra });
function harness(
  currentMemberIdentityIdsForUnit?: (unitId: string) => Promise<readonly string[]>,
  access: {
    readable?: string[];
    windows?: Array<Record<string, unknown>>;
    groups?: Array<Record<string, unknown>>;
    now?: Date;
    confinements?: AccessConfinement[];
    communityDirectory?: import('../src/platform/pluginRuntime/communityDirectory').DirectoryRead;
    retiredSubgroups?: (unitId: string, groups: Array<{ chatId: string; parentId: string }>) => Promise<Array<{ chatId: string; formerParentId: string }>>;
  } = {}
) {
  const db = {
    $queryRaw: vi.fn<(...args: unknown[]) => Promise<unknown[]>>().mockResolvedValue([]),
    botSetting: { findUnique: vi.fn(async (_input: unknown) => null as { valueJson: unknown } | null) },
    runtimeBinding: { findMany: vi.fn(async (_input: unknown) => [] as unknown[]) },
    waMessage: { findMany: vi.fn(async (_input: unknown) => [] as Array<{
      id: string; chatId: string; waMsgId: string; authorWid: string | null;
    }>) },
    unitChat: { findMany: vi.fn().mockResolvedValue([]) },
    dismantledChat: { findMany: vi.fn(async () => [] as Array<Record<string, unknown>>) },
    federatedSubjectLink: { findFirst: vi.fn(async () => actor as typeof actor | null), findMany: vi.fn(async () => [{ identityId: 'identity', identity: { wid: '111@c.us', aliases: [{ wid: 'own@lid' }] } }]) },
    waIdentity: { findUnique: vi.fn(async () => ({ id: 'identity', wid: '111@c.us', aliases: [{ wid: 'own@lid' }] })) },
    unit: { findMany: vi.fn(async (_args?: unknown) => [{ id: 'scope', name: 'Community', chats: [{ chatId: 'serving@g.us' }] }] as Array<Record<string, unknown>>) },
    waChatArchiveUnitLink: { findMany: vi.fn(async (_input: unknown) => access.windows ?? [{ chatId: 'retired@g.us', validFrom: null, validUntil: new Date('2026-09-01T00:00:00Z') }]) },
    groupRegistry: { findFirst: vi.fn(async () => null as { chatId: string } | null), findMany: vi.fn(async (args: { select?: { chatProfiles?: unknown } }) => args.select?.chatProfiles ? [{ chatId: 'serving@g.us', chatProfiles: [{ botProfile: { pluginInstances: [{ id: 'enabled' }] } }] }] : access.groups ?? []) },
    waChat: { findMany: vi.fn(async (_input: unknown) => [] as Array<Record<string, unknown>>), findFirst: vi.fn(async (_input: unknown) => ({ id: 'retired', chatId: 'retired@g.us', context: 'GROUP', displayName: 'Old chat', group: null }) as Record<string, unknown> | null) },
    waMessageSearchDocument: { findFirst: vi.fn(async (_input: unknown) => null as Record<string, unknown> | null), findMany: vi.fn(async (_input: unknown) => []), count: vi.fn(async (_input: unknown) => 0), groupBy: vi.fn(async () => []) },
    sensitiveMessageSuppression: { findMany: vi.fn(async () => []) },
    waMessageMedia: { findFirst: vi.fn(async () => null), findMany: vi.fn(async () => []) }
  };
  const archive = { getMessageDetail: vi.fn(), getMediaDownload: vi.fn() };
  const batchArchive = {
    ...archive,
    conversationAvatarDataUrls: vi.fn(async (_ids: string[]) => new Map<string,string>()),
    messagePreviewsById: vi.fn(async (_input: unknown) => [] as Array<{searchDocumentId:string;chatId:string;sentAt:string;authorName:string;text:string;type:string}>),
    getMessageDetails: vi.fn(async (input: { searchDocumentIds: string[] }) => Promise.all(input.searchDocumentIds.map(searchDocumentId => archive.getMessageDetail({ ...input, searchDocumentId })))),
    avatarDataUrlsForMessages: vi.fn(async () => new Map<string, string>()),
    visibleTimelineTargetWaMsgIds: vi.fn(async () => [])
  };
  const exporter = { exportAuthorizedMessages: vi.fn() };
  const service = new ChatArchiveWebService({
    communityDirectory: access.communityDirectory,
    externalAccess: async () => true,
    memberReader: async () => new Set(access.readable ?? (access.windows ?? [{chatId:'retired@g.us'}]).map(row => String(row.chatId))),
    allowLegacyV1: true, installationId: 'installation', scopePluginId: 'official.chat-archive', db: db as never, archive: batchArchive as never, exporter: exporter as never, whatsAppAccountId: 'account', runtimeBindingId: 'runtime', issuer: actor.issuer, allowedUnitIds: ['scope'], currentMemberIdentityIdsForUnit, ...(access.confinements ? { confinements: { confinementsFor: async () => access.confinements! } } : {}), ...(access.now ? { now: () => access.now! } : {}), ...(access.retiredSubgroups ? { retiredSubgroups: access.retiredSubgroups } : {}) });
  return { db, archive: batchArchive, exporter, service };
}
describe('archive web service authorization', () => {
  it('restricts linked navigation and web reads to retained chats during suspension', async () => {
    const now = new Date('2026-08-01T12:00:00Z');
    const groups = [{ id: 'retained', chatId: 'retained@g.us' }, { id: 'other', chatId: 'other@g.us' }]
      .map(group => ({ ...group, communityMetadata: null, accessRecords: [{ id: 'stale' }], participantsSyncedAt: now, participantSyncStatus: 'fetched' }));
    // A suspension recorded by a moderation plugin keeps the groups held when it started.
    const confinements = [{ unitId: 'scope', unitIds: ['scope'], identityId: 'identity', allowedGroupIds: ['retained'], pluginId: 'test.moderation', ref: 'case' }];
    const { service, db } = harness(async () => ['identity'], { now, groups, confinements,
      windows: groups.map(group => ({ chatId: group.chatId, validFrom: null, validUntil: null })) });
    db.waChat.findMany.mockResolvedValue([{ chatId: 'retained@g.us', id: 'chat-1' }]);
    const choices = [{ unitId: 'scope', chatIds: groups.map(group => group.chatId) }];
    expect(await service.navigationChats('identity', choices)).toEqual({ scope: { 'retained@g.us': 'chat-1' } });
    expect(db.waChat.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { runtimeBindingId: { in: ['runtime'] }, context: 'GROUP', chatId: { in: ['retained@g.us'] } } }));
    db.waChat.findFirst.mockResolvedValue({ id: 'chat-1', chatId: 'retained@g.us', context: 'GROUP', displayName: 'Held', group: null });
    db.waMessageSearchDocument.findFirst.mockResolvedValue({ id: 'held-sticker', timestamp: now, messageType: 'sticker',
      fromMe: false, bodyText: '', message: { waMsgId: 'one', payloadJson: null, media: [] } } as never);
    const plugin = vi.fn();
    service.setArchivedStickerHost({ coveredGroup: vi.fn(), currentMembers: vi.fn(), deliveryChatId: vi.fn(), plugin });
    const selected = { selection: { unitId: 'scope' }, chatId: 'chat-1', messageId: 'held-sticker' };
    const read = await service.read(request({ ...selected, op: 'message' }));
    expect(read).toMatchObject({ kind: 'json', body: { message: { type: 'sticker' } } });
    expect(read.kind === 'json' && 'actions' in read.body).toBe(false);
    expect(await service.read(request({ ...selected, op: 'send-sticker' }))).toMatchObject({ kind: 'json', body: { result: 'refused' } });
    expect(plugin).not.toHaveBeenCalled();
    db.federatedSubjectLink.findFirst.mockResolvedValue(null);
    expect(await service.navigationChats('identity', choices)).toEqual({});
  });

  it('labels current authorized member rows without publishing provider-supplied chat addresses', async () => {
    const communityDirectory = vi.fn(async () => ({ sections: [
      { id: 'events', label: 'Events', chatIds: ['live@g.us', 'outside@g.us', 'old@g.us'] }
    ] }));
    const { db, service } = harness(undefined, { communityDirectory, windows: [
      { chatId: 'live@g.us', runtimeBindingId: 'runtime', validFrom: null, validUntil: null },
      { chatId: 'old@g.us', runtimeBindingId: 'runtime', validFrom: null, validUntil: new Date('2026-10-01') }
    ], groups: [{ chatId: 'community@g.us', displayName: 'Neighbours' }] });
    db.waChat.findMany.mockResolvedValue(['live', 'old'].map(id => ({
      id, chatId: id + '@g.us', runtimeBindingId: 'runtime', context: 'GROUP', displayName: id,
      group: { enrollmentStatus: id === 'live' ? 'ENROLLED' : 'LEFT', communityMetadata: { linkedParentChatId: 'community@g.us' } }
    })));
    db.waMessageSearchDocument.groupBy.mockResolvedValue(['live', 'old'].map(id => ({
      chatId: id + '@g.us', _count: { _all: 1 }, _min: { timestamp: new Date('2026-09-01') }, _max: { timestamp: new Date('2026-09-01') }
    })) as never);
    const result = await service.read(request({ op: 'chats', selection: { unitId: 'scope' } }));
    expect(communityDirectory).toHaveBeenCalledWith('scope', 'community@g.us', ['live@g.us']);
    const items = (result as { body: { items: Array<{ id: string; section?: unknown }> } }).body.items;
    expect(items).toHaveLength(2);
    expect(items.find(row => row.id === 'live')?.section).toEqual({ id: 'events', label: 'Events', order: 0 });
    expect(items.find(row => row.id === 'old')?.section).toBeUndefined();
    expect(JSON.stringify(result)).not.toContain('@g.us');
  });

  it('returns community labels only for authorized chat rows without exposing WhatsApp addresses', async () => {
    const { db, archive, service } = harness(undefined, { groups: [{ chatId: 'retired@g.us', displayName: 'Old chat',
      communityMetadata: { linkedParentChatId: 'community@g.us', isHidden: false, visibilityObservedAt: new Date() }, accessRecords: [] },
      { chatId: 'community@g.us', displayName: 'Neighbours' }] });
    db.waChat.findMany.mockResolvedValue([{ id: 'retired', chatId: 'retired@g.us', context: 'GROUP', displayName: 'Old chat',
      group: { displayName: 'Old chat', enrollmentStatus: 'LEFT', communityMetadata: { linkedParentChatId: 'community@g.us' } } }]);
    db.waMessageSearchDocument.groupBy.mockResolvedValue([{ chatId: 'retired@g.us', _count: { _all: 2 },
      _min: { timestamp: new Date('2026-08-01') }, _max: { timestamp: new Date('2026-08-02') } }] as never);
    db.waMessageSearchDocument.findFirst.mockResolvedValue({ id: 'visible-last' } as never);
    archive.messagePreviewsById.mockResolvedValue([{ searchDocumentId: 'visible-last', chatId: 'retired@g.us', sentAt: '2026-08-02T18:42:00.000Z', authorName: 'Ana', text: 'A safe preview', type: 'chat' }]);
    const result = await service.read(request({ op: 'chats', selection: { unitId: 'scope' } }));
    expect(result).toMatchObject({ body: { items: [{ lastMessage: { authorName: 'Ana', text: 'A safe preview', sentAt: '2026-08-02T18:42:00.000Z' } }] } });
    expect(archive.messagePreviewsById).toHaveBeenCalledWith(expect.objectContaining({ searchDocumentIds: ['visible-last'] }));
    expect(db.waMessageSearchDocument.findFirst.mock.calls[0]?.[0]).toMatchObject({ where: { AND: expect.arrayContaining([expect.objectContaining({ redactedAt: null }), { chatId: 'retired@g.us' }]) }, orderBy: [{ timestamp: 'desc' }, { id: 'desc' }] });

    expect(result).toMatchObject({ body: { items: [{ id: 'retired', retired: true, community: { title: 'Neighbours' } }] } });
    expect(JSON.stringify(result)).not.toContain('@g.us');
    const body = (result as { body: { items: Array<{ community: { id: string } }> } }).body;
    expect(body.items[0]!.community.id).toMatch(/^community_[a-f0-9]{32}$/);
    expect(db.groupRegistry.findMany.mock.calls.map(call => call[0])).toEqual(expect.arrayContaining([expect.objectContaining({ where: { runtimeBindingId: 'runtime', chatId: { in: ['community@g.us'] } } })]));
  });

  it('nests a retired chat under the community it left only where the retired-subgroups provider says so (USER 12-14)', async () => {
    const setup = (retiredSubgroups?: (unitId: string, groups: Array<{ chatId: string; parentId: string }>) => Promise<Array<{ chatId: string; formerParentId: string }>>) => {
      const built = harness(undefined, { windows: [
        { chatId: 'event@g.us', runtimeBindingId: 'runtime', validFrom: null, validUntil: new Date('2026-10-01T00:00:00Z') },
        { chatId: 'other@g.us', runtimeBindingId: 'runtime', validFrom: null, validUntil: new Date('2026-09-01T00:00:00Z') },
        { chatId: 'live@g.us', runtimeBindingId: 'runtime', validFrom: null, validUntil: null }
      ], groups: [{ chatId: 'community@g.us', displayName: 'Neighbours' }], ...(retiredSubgroups ? { retiredSubgroups } : {}) });
      built.db.waChat.findMany.mockResolvedValue(['event', 'other', 'live'].map(id => ({ id, chatId: `${id}@g.us`, runtimeBindingId: 'runtime',
        context: 'GROUP', displayName: id, group: { displayName: id, enrollmentStatus: id === 'live' ? 'ENROLLED' : 'LEFT', communityMetadata: null } })));
      built.db.waMessageSearchDocument.groupBy.mockResolvedValue(['event', 'other', 'live'].map(id => ({ chatId: `${id}@g.us`, _count: { _all: 1 },
        _min: { timestamp: new Date('2026-08-01') }, _max: { timestamp: new Date('2026-08-02') } })) as never);
      // Both left the community; the second one left it under another unit (no parent recorded).
      built.db.dismantledChat.findMany.mockResolvedValue([
        { chatId: 'event@g.us', formerParentChatId: 'community@g.us', formerUnitId: 'scope', formerRelationOwner: null, dismantledAt: new Date('2026-10-01T00:00:00Z') },
        { chatId: 'other@g.us', formerParentChatId: null, formerUnitId: 'other-unit', formerRelationOwner: null, dismantledAt: new Date('2026-09-01T00:00:00Z') }]);
      built.db.unit.findMany.mockImplementation(async (args?: unknown) => JSON.stringify(args ?? {}).includes('COMMUNITY')
        ? [{ id: 'other-unit', rootChatId: 'community@g.us' }] : [{ id: 'scope', name: 'Community', chats: [{ chatId: 'serving@g.us' }] }]);
      return built;
    };
    type Listed = { body: { items: Array<{ id: string; retired: boolean; community?: { title: string } }> } };
    const items = async (built: ReturnType<typeof setup>) => {
      const result = await built.service.read(request({ op: 'chats', selection: { unitId: 'scope' } })) as unknown as Listed;
      return new Map(result.body.items.map(item => [item.id, item]));
    };
    // No provider (an ungoverned community, or Governor not installed): retired chats stay as they are, unnested.
    const plain = await items(setup());
    expect(plain.get('event')).toMatchObject({ retired: true });
    expect(plain.get('event')?.community).toBeUndefined();
    expect(plain.get('other')?.community).toBeUndefined();
    // The provider confirms one; the archive ignores a confirmation for a parent it did not ask about.
    const asked: Array<Array<{ chatId: string; parentId: string }>> = [];
    const governed = setup(async (unitId, groups) => { expect(unitId).toBe('scope'); asked.push(groups);
      return [{ chatId: 'event@g.us', formerParentId: 'community@g.us' }, { chatId: 'other@g.us', formerParentId: 'elsewhere@g.us' }]; });
    const nested = await items(governed);
    expect(asked[0]?.map(group => [group.chatId, group.parentId])).toEqual([['event@g.us', 'community@g.us'], ['other@g.us', 'community@g.us']]);
    expect(nested.get('event')).toMatchObject({ retired: true, community: { title: 'Neighbours' } });
    expect(nested.get('other')?.community).toBeUndefined();
    expect(nested.get('live')?.retired).toBe(false);
    expect(nested.get('live')?.community).toBeUndefined();
    // A failing provider nests nothing.
    expect((await items(setup(async () => { throw new Error('down'); }))).get('event')?.community).toBeUndefined();
  });

  it("reads a moved community's history from every bot it was linked through, each within its own window", async () => {
    const moved = new Date('2026-11-30T15:26:45Z');
    const { db, service } = harness(undefined, { windows: [
      { chatId: 'group@g.us', runtimeBindingId: 'old-bot', validFrom: null, validUntil: moved },
      { chatId: 'group@g.us', runtimeBindingId: 'runtime', validFrom: moved, validUntil: null }
    ], groups: [{ chatId: 'group@g.us', displayName: 'Group', communityMetadata: { isHidden: false }, accessRecords: [] }] });
    db.waChat.findMany.mockResolvedValue([
      { id: 'old-chat', chatId: 'group@g.us', runtimeBindingId: 'old-bot', context: 'GROUP', displayName: 'Group', group: null },
      { id: 'new-chat', chatId: 'group@g.us', runtimeBindingId: 'runtime', context: 'GROUP', displayName: 'Group', group: null }
    ]);
    db.$queryRaw.mockResolvedValueOnce([{ chatId: 'group@g.us', count: 3,
      first: new Date('2026-08-01'), last: new Date('2026-11-30T17:00:00Z') }]);
    const result = await service.read(request({ op: 'chats', selection: { unitId: 'scope' } }));
    expect(db.waChatArchiveUnitLink.findMany.mock.calls[0]?.[0]).toMatchObject({ where: { unitId: 'scope' } });
    expect(db.waChat.findMany.mock.calls[0]?.[0]).toMatchObject({ where: { runtimeBindingId: { in: ['old-bot', 'runtime'] } } });
    // One chat row, the serving bot's.
    expect((result as { body: { items: Array<{ id: string }> } }).body.items.map(item => item.id)).toEqual(['new-chat']);
    const query = db.$queryRaw.mock.calls[0]?.[1] as { values: string[] };
    expect(JSON.parse(query.values[0]!)).toEqual([
      { chat: 'group@g.us', binding: 'old-bot', starts: null, ends: moved.toISOString() },
      { chat: 'group@g.us', binding: 'runtime', starts: moved.toISOString(), ends: null }
    ]);
  });

  it('limits each preview to the selected chat and all of its authorized binding windows', async () => {
    const moved = new Date('2026-11-30T15:26:45Z');
    const { db, service } = harness(undefined, { windows: [
      { chatId: 'group@g.us', runtimeBindingId: 'old-bot', validFrom: null, validUntil: moved },
      { chatId: 'group@g.us', runtimeBindingId: 'runtime', validFrom: moved, validUntil: null },
      { chatId: 'sibling@g.us', runtimeBindingId: 'runtime', validFrom: null, validUntil: null }
    ] });
    db.waChat.findMany.mockResolvedValue(['group', 'sibling'].map(id => ({
      id, chatId: `${id}@g.us`, runtimeBindingId: 'runtime', context: 'GROUP', displayName: id, group: null
    })));
    db.$queryRaw.mockResolvedValueOnce(['group', 'sibling'].map((id, index) => ({
      chatId: `${id}@g.us`, count: 1, first: moved, last: new Date(moved.getTime() - index)
    })));
    await service.read(request({ op: 'chats', selection: { unitId: 'scope' } }));
    const sharedPreview = db.$queryRaw.mock.calls[1]?.[1] as { values: string[] };
    expect(JSON.parse(sharedPreview.values[0]!)).toEqual([
      { chat: 'group@g.us', binding: 'old-bot', starts: null, ends: moved.toISOString() },
      { chat: 'group@g.us', binding: 'runtime', starts: moved.toISOString(), ends: null }
    ]);
    const [singlePreview] = db.waMessageSearchDocument.findFirst.mock.calls.map(call => JSON.stringify(call));
    expect(singlePreview).toContain('sibling@g.us');
    expect(singlePreview).not.toContain('group@g.us');
    expect(singlePreview).not.toContain('old-bot');
  });

  it("opens a moved community's transcript through an archive reader for both bots", async () => {
    const moved = new Date('2026-11-30T15:26:45Z');
    const { db, archive, exporter, service } = harness(undefined, { windows: [
      { chatId: 'retired@g.us', runtimeBindingId: 'old-bot', validFrom: null, validUntil: moved },
      { chatId: 'retired@g.us', runtimeBindingId: 'runtime', validFrom: moved, validUntil: null }
    ] });
    const forReadBindings = vi.fn((_bindingIds: readonly string[]) => archive);
    (archive as unknown as { forReadBindings: typeof forReadBindings }).forReadBindings = forReadBindings;
    const timestamp = new Date('2026-08-03T10:00:00Z');
    db.$queryRaw.mockResolvedValueOnce([{ count: 1 }]).mockResolvedValueOnce([
      { id: 'old-message', timestamp, paginationTimestamp: timestamp, runtimeBindingId: 'old-bot' }
    ]);
    archive.getMessageDetail.mockResolvedValue({ searchDocumentId: 'old-message', waMessageId: 'row', waMsgId: 'raw',
      chatId: 'retired@g.us', authorIdentity: { identityId: 'alex', displayName: 'Alex', wids: [] },
      fromMe: false, timestamp, messageType: 'chat', bodyText: 'From the old bot', hasMedia: false, media: [], mentions: [], reactions: [] });
    exporter.exportAuthorizedMessages.mockResolvedValue({ buffer: Buffer.from('<html/>') });
    await service.read(request({ op: 'view', selection: { unitId: 'scope' }, chatId: 'retired' }));
    expect(db.waChat.findFirst.mock.calls[0]?.[0]).toMatchObject({ where: { runtimeBindingId: { in: ['old-bot', 'runtime'] } } });
    expect(forReadBindings).toHaveBeenCalledWith(['old-bot', 'runtime']);
    expect(archive.getMessageDetail).toHaveBeenCalled();
  });

  it.each(['view', 'media-view'] as const)('loads avatars only for the authorized %s page', async op => {
    const { db, archive, exporter, service } = harness();
    const timestamp = new Date('2026-08-03T10:00:00Z');
    db.waMessageSearchDocument.findMany.mockResolvedValue([{ id: 'visible', timestamp, paginationTimestamp: timestamp }] as never);
    archive.getMessageDetail.mockResolvedValue({ searchDocumentId: 'visible', waMessageId: 'row', waMsgId: 'raw',
      chatId: 'retired@g.us', authorIdentity: { identityId: 'alex', displayName: 'Alex', wids: [] },
      fromMe: false, timestamp, messageType: 'chat', bodyText: 'Hello', hasMedia: false, media: [], mentions: [], reactions: [] });
    const avatars = new Map([['alex', 'data:image/png;base64,aGVsbG8=']]);
    archive.avatarDataUrlsForMessages.mockResolvedValue(avatars);
    exporter.exportAuthorizedMessages.mockResolvedValue({ buffer: Buffer.from('<html/>') });
    await service.read(request({ op, selection: { unitId: 'scope' }, chatId: 'retired' }));
    expect(archive.avatarDataUrlsForMessages).toHaveBeenCalledWith(
      [expect.objectContaining({ searchDocumentId: 'visible' })],
      { maxDataUrlCharacters: 2 * 1024 * 1024, prioritizeMessageOrder: true });
    expect(exporter.exportAuthorizedMessages).toHaveBeenCalledWith(expect.objectContaining({ avatarDataUrls: avatars }));
    db.waChatArchiveUnitLink.findMany.mockResolvedValue([]);
    archive.avatarDataUrlsForMessages.mockClear();
    await expect(service.read(request({ op, selection: { unitId: 'scope' }, chatId: 'retired' }))).rejects.toMatchObject({ statusCode: 404 });
    expect(archive.avatarDataUrlsForMessages).not.toHaveBeenCalled();
  });

  it('renders embedded conversations from the signed-in member’s stable identity and strips raw WhatsApp addresses', async () => {
    const { db, archive, exporter, service } = harness();
    const timestamp = new Date('2026-08-03T00:00:00Z');
    const ids = ['viewer', 'same-name', 'bot'];
    db.waMessageSearchDocument.findMany.mockResolvedValue(ids.map(id => ({ id, timestamp, paginationTimestamp: timestamp })) as never);
    archive.getMessageDetail.mockImplementation(async ({ searchDocumentId }) => ({
      searchDocumentId, waMessageId: 'row-' + searchDocumentId, waMsgId: 'raw-' + searchDocumentId,
      chatId: 'retired@g.us', timestamp, messageType: 'text', bodyText: 'Message', hasMedia: false,
      mentions: [], reactions: [], fromMe: searchDocumentId === 'bot', authorWid: '900:3@lid',
      authorIdentity: { identityId: searchDocumentId === 'viewer' ? 'identity' : searchDocumentId,
        displayName: 'Alex', wids: ['900@lid'], lids: ['900@lid'], aliases: ['900@lid'] }
    }));
    exporter.exportAuthorizedMessages.mockResolvedValue({ buffer: Buffer.from('<html>history</html>') });

    await service.read(request({ op: 'view', selection: { unitId: 'scope' }, chatId: 'retired', presentation: 'embedded' }));

    const rendered = exporter.exportAuthorizedMessages.mock.calls[0]?.[0];
    expect(rendered.viewerIdentityIds).toEqual(['identity']);
    expect(rendered.embeddedOwnMessageIds).toBeUndefined();
    expect(rendered.messages).toContainEqual(expect.objectContaining({
      searchDocumentId: 'viewer', authorIdentity: expect.objectContaining({ identityId: 'identity', displayName: 'Alex', wids: [] }),
    }));
    expect(rendered.messages.every((message: { authorWid?: string }) => message.authorWid === undefined)).toBe(true);
  });

  it('revalidates revisions, ignores observation refresh, and rejects real revocation before an unchanged response', async () => {
    const { db, exporter, service } = harness();
    const body = request({ op: 'view', selection: { unitId: 'scope' }, chatId: 'retired', deferredMedia: true, presentation: 'embedded', snapshot: '2026-10-01T00:00:00.000Z' });
    exporter.exportAuthorizedMessages.mockResolvedValue({ buffer: Buffer.from('<html>page</html>') });
    const first = await service.read(body);
    if (first.kind !== 'json' || !('revision' in first.body)) throw new Error('missing revision');
    const revision = first.body.revision;
    exporter.exportAuthorizedMessages.mockImplementation(async () => {
      db.waChatArchiveUnitLink.findMany.mockResolvedValue([{ chatId: 'retired@g.us', validFrom: null, validUntil: new Date('2026-09-01T00:00:00Z'), visibilityObservedAt: new Date(), displayName: 'refreshed' }]);
      return { buffer: Buffer.from('<html>page</html>') };
    });
    await expect(service.read({ ...body, knownRevision: revision })).resolves.toMatchObject({ body: { notModified: true, revision } });
    exporter.exportAuthorizedMessages.mockResolvedValue({ buffer: Buffer.from('<html>redacted</html>') });
    const changed = await service.read({ ...body, knownRevision: revision });
    expect(changed).toMatchObject({ body: { html: '<html>redacted</html>' } });
    exporter.exportAuthorizedMessages.mockImplementation(async () => {
      db.waChatArchiveUnitLink.findMany.mockResolvedValue([]);
      return { buffer: Buffer.from('<html>page</html>') };
    });
    await expect(service.read({ ...body, knownRevision: revision })).rejects.toMatchObject({ statusCode: 404 });
  });

  it('locates full-chat context with a compatible snapshot cursor and rejects missing targets', async () => {
    const { db, exporter, service } = harness();
    db.waMessageSearchDocument.findFirst.mockResolvedValue({ id: 'target', paginationTimestamp: new Date('2026-08-03T00:00:00Z') } as never);
    db.waMessageSearchDocument.count.mockResolvedValue(51);
    db.waMessageSearchDocument.findMany.mockResolvedValue([{ id: 'boundary', paginationTimestamp: new Date('2026-08-04T00:00:00Z') }] as never);
    const located = await service.read(request({ op: 'locate-message', selection: { unitId: 'scope' }, chatId: 'retired', messageId: 'target', pageSize: 50 }));
    if (located.kind !== 'json' || !('cursor' in located.body)) throw new Error('missing location');
    expect(located.body).toMatchObject({ page: 2, messageId: 'target' });
    expect(db.waMessageSearchDocument.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 49, take: 1 }));
    db.waMessageSearchDocument.findMany.mockResolvedValue([]);
    exporter.exportAuthorizedMessages.mockResolvedValue({ buffer: Buffer.from('<html/>') });
    await expect(service.read(request({ op: 'view', selection: { unitId: 'scope' }, chatId: 'retired', pageSize: 50, cursor: located.body.cursor, deferredMedia: true }))).resolves.toMatchObject({ kind: 'json' });
    db.waMessageSearchDocument.findFirst.mockResolvedValue(null);
    await expect(service.read(request({ op: 'locate-message', selection: { unitId: 'scope' }, chatId: 'retired', messageId: 'missing' }))).rejects.toMatchObject({ statusCode: 404 });
  });
  it('locates an arbitrary message or media page without walking intervening cursors', async () => {
    const { db, service } = harness();
    db.waMessageSearchDocument.count.mockResolvedValue(123);
    db.waMessageSearchDocument.findMany.mockResolvedValue([
      { id: 'boundary', paginationTimestamp: new Date('2026-08-04T00:00:00Z') }
    ] as never);
    const located = await service.read(request({ op: 'locate-page', selection: { unitId: 'scope' },
      chatId: 'retired', section: 'messages', page: 3, pageSize: 50, order: 'desc' }));
    expect(located).toMatchObject({ kind: 'json', body: { page: 3, pageCount: 3, cursor: expect.any(String) } });
    expect(db.waMessageSearchDocument.findMany).toHaveBeenCalledWith(expect.objectContaining({ skip: 99, take: 1 }));

    db.waMessageSearchDocument.count.mockResolvedValue(25);
    await expect(service.read(request({ op: 'locate-page', selection: { unitId: 'scope' }, chatId: 'retired',
      section: 'media', page: 99, pageSize: 24, query: 'report' }))).resolves.toMatchObject({
        body: { page: 2, pageCount: 2 }
      });
    expect(db.waMessageSearchDocument.findMany.mock.calls.at(-1)?.[0]).toMatchObject({
      where: { AND: expect.arrayContaining([expect.objectContaining({ message: { is: { hasMedia: true } } })]) },
      skip: 23,
      take: 1
    });
  });
  it('preserves descending bookmarks from before the shared reader and rejects changing their direction', async () => {
    const { service, exporter } = harness();
    exporter.exportAuthorizedMessages.mockResolvedValue({ buffer: Buffer.from('<html>old bookmark</html>') });
    const input = chatArchiveWebRequestSchema.parse(request({ op: 'view', selection: { unitId: 'scope' }, chatId: 'retired' }));
    const hash = createHash('sha256').update(JSON.stringify(input)).digest('hex');
    const cursor = Buffer.from(JSON.stringify({ v: 1, hash, id: 'retained-row', t: '2026-08-01T00:00:00.000Z' })).toString('base64url');
    await expect(service.read({ ...input, cursor, order: 'desc', locale: 'pt-PT', presentation: 'embedded' })).resolves.toMatchObject({ body: { html: '<html>old bookmark</html>' } });
    await expect(service.read({ ...input, cursor, order: 'asc' })).rejects.toMatchObject({ publicCode: 'invalid_cursor' });
  });
  it('accepts Platform scope grants without any WhatsApp participant lookup', async () => {
    const membership = vi.fn(async () => { throw new Error('must not contact WhatsApp'); });
    const { db, service } = harness(membership);
    const envelope = { schemaVersion: 2, request: request({ op: 'catalog' }), authorization: {
      installationId: 'installation', identityIds: ['identity'], unitIds: ['scope'], expiresAt: '2099-01-01T00:00:00Z'
    } };
    expect(await service.read(envelope)).toMatchObject({ body: { units: [{ id: 'scope' }] } });
    expect(membership).not.toHaveBeenCalled();
    expect(db.federatedSubjectLink.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ identityId: { in: ['identity'] } }) }));
    expect(JSON.stringify(db.groupRegistry.findMany.mock.calls)).not.toContain('accessRecords');
    for (const authorization of [ { ...envelope.authorization, installationId: 'other' },
      { ...envelope.authorization, expiresAt: '2000-01-01T00:00:00Z' } ]) {
      await expect(service.read({ ...envelope, authorization })).rejects.toMatchObject({ statusCode: 503 });
    }
  });
  it('accepts an exact Platform scope for a machine actor without a WhatsApp identity', async () => {
    const membership = vi.fn(async () => { throw new Error('must not contact WhatsApp'); });
    const { db, service } = harness(membership);
    db.federatedSubjectLink.findMany.mockResolvedValue([]);
    const result = await service.read({
      schemaVersion: 2,
      request: request({ op: 'catalog' }),
      authorization: {
        installationId: 'installation',
        identityIds: [],
        unitIds: ['scope'],
        expiresAt: '2099-01-01T00:00:00Z'
      }
    });
    expect(result).toMatchObject({
      body: { units: [{ id: 'scope' }], personal: { available: false } }
    });
    expect(membership).not.toHaveBeenCalled();
    expect(JSON.stringify(db.groupRegistry.findMany.mock.calls)).not.toContain('accessRecords');
  });
  it('enforces the provider decision before loading hidden subgroup windows', async () => {
    const now = new Date('2026-10-01T12:00:00.000Z');
    const window = {
      chatId: 'retired@g.us', linkedParentChatId: 'community@g.us', isHidden: true,
      visibilityObservedAt: now, validFrom: null, validUntil: null
    };
    const group = {
      chatId: 'retired@g.us', participantsSyncedAt: now, participantSyncStatus: 'success',
      communityMetadata: { linkedParentChatId: 'community@g.us', isHidden: true, visibilityObservedAt: now },
      accessRecords: [] as Array<{ id: string }>
    };
    const denied = harness(undefined, { windows: [window], groups: [group], readable: [], now });
    await expect(denied.service.read(request({ op: 'messages', selection: { unitId: 'scope' }, chatId: 'retired' })))
      .rejects.toMatchObject({ statusCode: 404 });
    expect(denied.db.waMessageSearchDocument.count).not.toHaveBeenCalled();

    const allowed = harness(undefined, { windows: [window], groups: [{ ...group, accessRecords: [{ id: 'membership' }] }], now });
    await expect(allowed.service.read(request({ op: 'messages', selection: { unitId: 'scope' }, chatId: 'retired' })))
      .resolves.toMatchObject({ body: { total: 0, items: [] } });
  });

  it('only opens provider-approved windows regardless of observation age', async () => {
    const now = new Date('2026-10-01T12:00:00.000Z');
    const visible = {
      chatId: 'retired@g.us', linkedParentChatId: 'community@g.us', isHidden: false,
      visibilityObservedAt: now, validFrom: null, validUntil: null
    };
    const current = harness(undefined, { windows: [visible], groups: [], now });
    await expect(current.service.read(request({ op: 'messages', selection: { unitId: 'scope' }, chatId: 'retired' })))
      .resolves.toMatchObject({ body: { total: 0 } });

    const stale = harness(undefined, { windows: [{ ...visible, visibilityObservedAt: new Date('2026-10-01T11:29:59.999Z') }], groups: [], now });
    await expect(stale.service.read(request({ op: 'messages', selection: { unitId: 'scope' }, chatId: 'retired' })))
      .resolves.toMatchObject({ body: { total: 0 } });

    const unclassified = harness(undefined, { windows: [{ ...visible, isHidden: null, visibilityObservedAt: null }], groups: [], readable: [], now });
    await expect(unclassified.service.read(request({ op: 'messages', selection: { unitId: 'scope' }, chatId: 'retired' })))
      .rejects.toMatchObject({ statusCode: 404 });
  });
  it('rechecks local links after rendering centrally authorized history', async () => {
    const membership = vi.fn();
    const { db, service, exporter } = harness(membership);
    exporter.exportAuthorizedMessages.mockImplementation(async () => {
      db.federatedSubjectLink.findMany.mockResolvedValue([]);
      return { buffer: Buffer.from('secret') };
    });
    await expect(service.read({ schemaVersion: 2, request: request({ op: 'view', selection: { unitId: 'scope' }, chatId: 'retired' }),
      authorization: { installationId: 'installation', identityIds: ['identity'], unitIds: ['scope'], expiresAt: '2099-01-01T00:00:00Z' }
    })).rejects.toMatchObject({ statusCode: 404 });
    expect(membership).not.toHaveBeenCalled();
  });
  it('renders a bounded rich page even when the conversation is too large for a full export', async () => {
    const { db, archive, exporter, service } = harness();
    const rows = ['newest', 'older', 'next'].map((id, index) => ({ id, timestamp: new Date(Date.UTC(2026, 7, 3 - index)) }));
    db.waMessageSearchDocument.count.mockResolvedValue(9000);
    db.waMessageSearchDocument.findMany.mockResolvedValue(rows as never);
    archive.getMessageDetail.mockImplementation(async ({ searchDocumentId }) => ({
      searchDocumentId, waMessageId: 'transport-row', waMsgId: 'transport-id', chatId: 'retired@g.us',
      authorWid: '111@c.us', authorIdentity: { identityId: 'identity', displayName: 'Alex', wids: ['111@c.us'] },
      timestamp: rows.find(row => row.id === searchDocumentId)!.timestamp, messageType: 'chat', bodyText: searchDocumentId,
      fromMe: false, hasMedia: false, media: [], mentions: [], reactions: [], payloadJson: { secret: true },
    }));
    exporter.exportAuthorizedMessages.mockResolvedValue({ buffer: Buffer.from('<html>rich page</html>') });
    const input = request({ op: 'view', selection: { unitId: 'scope' }, chatId: 'retired', pageSize: 2 });
    const result = await service.read(input);
    expect(result).toMatchObject({ kind: 'json', body: { html: '<html>rich page</html>', total: 9000, pageInfo: { hasNextPage: true } } });
    expect((result as { body: Record<string, unknown> }).body).not.toHaveProperty('mediaTotal');
    expect(archive.getMessageDetails).toHaveBeenCalledTimes(1);
    expect(archive.getMessageDetails).toHaveBeenCalledWith(expect.objectContaining({ searchDocumentIds: ['newest', 'older'] }));
    expect(db.waMessageSearchDocument.findMany).toHaveBeenCalledWith(expect.objectContaining({ take: 3, orderBy: [{ paginationTimestamp: 'desc' }, { id: 'desc' }] }));
    expect(exporter.exportAuthorizedMessages).toHaveBeenCalledWith(expect.objectContaining({
      format: 'html',
      chatId: 'retired',
      viewerIdentityIds: ['identity'],
      messages: [expect.objectContaining({ bodyText: 'newest' }), expect.objectContaining({ bodyText: 'older' })]
    }));
    expect(JSON.stringify(exporter.exportAuthorizedMessages.mock.calls)).not.toMatch(/111@c.us|transport-id|payloadJson/);
    const cursor = (result as { body: { pageInfo: { nextCursor: string } } }).body.pageInfo.nextCursor;
    await expect(service.read({ ...input, cursor, query: 'different' })).rejects.toMatchObject({ publicCode: 'invalid_cursor' });
    await expect(service.read({ ...input, cursor, order: 'asc' })).rejects.toMatchObject({ publicCode: 'invalid_cursor' });
    await service.read({ ...input, cursor, locale: 'pt-PT', presentation: 'embedded' });
    expect(db.waMessageSearchDocument.findMany.mock.calls.at(-1)?.[0]).toMatchObject({ where: { AND: expect.arrayContaining([
      expect.objectContaining({ AND: expect.arrayContaining([expect.objectContaining({ firstArchivedAt: expect.anything() })]) }),
      expect.objectContaining({ OR: expect.arrayContaining([expect.objectContaining({ paginationTimestamp: { lt: expect.any(Date) } })]) })
    ]) } });
    await service.read({ ...input, order: 'asc' });
    expect(db.waMessageSearchDocument.findMany.mock.calls.at(-1)?.[0]).toMatchObject({ orderBy: [{ paginationTimestamp: 'asc' }, { id: 'asc' }] });
  });
  it('renders private bot conversations from the human viewer perspective', async () => {
    const { db, archive, exporter, service } = harness();
    const timestamp = new Date('2026-08-03T10:00:00.000Z');
    db.waChat.findFirst.mockResolvedValue({
      id: 'private', chatId: '111@c.us', runtimeBindingId: 'runtime', context: 'PRIVATE', displayName: 'Contacto de ensaio', group: null
    });
    db.waMessageSearchDocument.count.mockResolvedValue(1);
    db.waMessageSearchDocument.findMany.mockResolvedValue([
      { id: 'private-message', timestamp, paginationTimestamp: timestamp }
    ] as never);
    archive.getMessageDetail.mockResolvedValue({
      searchDocumentId: 'private-message', waMessageId: 'private-row', waMsgId: 'private-transport-id',
      chatId: '111@c.us', authorWid: '111@c.us',
      authorIdentity: { identityId: 'identity', displayName: 'Bruno Lopes', wids: ['111@c.us'], lids: [], aliases: [] },
      timestamp, messageType: 'chat', bodyText: 'Hello bot', fromMe: false, hasMedia: false,
      media: [], mentions: [], reactions: [], objectStateEvents: []
    });
    exporter.exportAuthorizedMessages.mockResolvedValue({ buffer: Buffer.from('<html>private page</html>') });

    await expect(service.read(request({
      op: 'view', selection: { personal: true }, chatId: 'private'
    }))).resolves.toMatchObject({ body: { html: '<html>private page</html>' } });

    expect(exporter.exportAuthorizedMessages).toHaveBeenCalledWith(expect.objectContaining({
      chatId: 'private',
      viewerIdentityIds: ['identity'],
      privateViewerPerspective: true
    }));
  });
  it('keeps reactions and object activity while replacing public transport addresses and mention tokens', async () => {
    const { db, archive, exporter, service } = harness();
    const timestamp = new Date('2026-08-03T10:00:00.000Z');
    db.waMessageSearchDocument.count.mockResolvedValue(1);
    db.waMessageSearchDocument.findMany.mockResolvedValue([
      { id: 'public-message', timestamp, paginationTimestamp: timestamp }
    ] as never);
    archive.getMessageDetail.mockResolvedValue({
      searchDocumentId: 'public-message', waMessageId: 'internal-row', waMsgId: 'transport-message@g.us',
      chatId: 'retired@g.us', authorWid: '351900000001@s.whatsapp.net',
      authorIdentity: { identityId: 'author-principal', displayName: 'Alice', wids: ['351900000001@s.whatsapp.net'], lids: [], aliases: [] },
      timestamp, messageType: 'poll_creation', archiveContent: { forwarded: true, forwardingScore: 4 }, bodyText: 'Hello @872', fromMe: false, hasMedia: false, media: [],
      mentions: [{ wid: '872345678901@lid', token: '@872', start: 6, length: 4,
        identity: { identityId: 'mentioned-principal', displayName: 'David', wids: [], lids: ['872345678901@lid'], aliases: [] } }],
      reactions: [{ sourceMessageId: 'reaction-transport-id', reactorWid: '351900000002@s.whatsapp.net', emoji: '👍', removed: false,
        timestamp: new Date('2026-08-03T10:01:00.000Z'),
        reactorIdentity: { identityId: 'reactor-principal', displayName: 'Bea', wids: ['351900000002@s.whatsapp.net'], lids: [], aliases: [] } }],
      objectStateEvents: [{ id: 'activity-row', sourceWaMsgId: 'vote-transport-id', targetWaMsgId: 'transport-message@g.us',
        eventKind: 'POLL_VOTE', actorWid: '351900000003@s.whatsapp.net',
        actorIdentity: { identityId: 'voter-principal', displayName: 'Carlos', wids: ['351900000003@s.whatsapp.net'], lids: [], aliases: [] },
        payload: { version: 1, kind: 'poll_vote', selectedOptions: [{ id: 'option-1', name: 'Yes' }] },
        occurredAt: new Date('2026-08-03T10:02:00.000Z'), removed: false }],
      objectView: { kind: 'poll', question: 'Go?', selectableOptionsCount: 1, allowAddOption: false,
        hideParticipantName: false, totalVoters: 1, options: [{ id: 'option-1', name: 'Yes', ordinal: 0,
          voteCount: 1, voters: [{ wid: '351900000003@s.whatsapp.net', displayName: 'Carlos' }] }] }
    });
    exporter.exportAuthorizedMessages.mockResolvedValue({ buffer: Buffer.from('<html>safe</html>') });

    await service.read(request({ op: 'view', selection: { unitId: 'scope' }, chatId: 'retired' }));

    const exported = exporter.exportAuthorizedMessages.mock.calls[0]?.[0];
    expect(exported.messages[0]).toMatchObject({
      waMsgId: 'public-message', bodyText: 'Hello @David', mentions: [], archiveContent: { forwarded: true, forwardingScore: 4 },
      reactions: [{ emoji: '👍', reactorIdentity: { displayName: 'Bea', wids: [], lids: [], aliases: [] } }],
      objectStateEvents: [{ eventKind: 'POLL_VOTE', actorIdentity: { displayName: 'Carlos', wids: [], lids: [], aliases: [] } }],
      objectView: { options: [{ voters: [{ displayName: 'Carlos', wid: expect.stringContaining('public-message_voter_') }] }] }
    });
    expect(JSON.stringify(exported.messages)).not.toMatch(/35190000000|872345678901|transport-message|reaction-transport|vote-transport/);
  });
  it('resolves an authorized quote before the live range and keeps the access window', async () => {
    const { db, archive, exporter, service } = harness();
    const replyTimestamp = new Date('2026-08-03T10:01:00.000Z');
    const targetTimestamp = new Date('2026-08-03T10:00:00.000Z');
    db.waMessageSearchDocument.count.mockResolvedValue(1);
    db.waMessageSearchDocument.findMany.mockResolvedValueOnce([
      { id: 'reply-document', timestamp: replyTimestamp, paginationTimestamp: replyTimestamp }
    ] as never);
    db.waMessage.findMany.mockResolvedValueOnce([{ waMsgId: 'raw-target-message-id', messageType: 'document',
      runtimeBindingId: 'runtime', reply: null, searchDocument: { id: 'target-document', timestamp: targetTimestamp } }] as never);
    archive.getMessageDetail.mockImplementation(async ({ searchDocumentId }) => searchDocumentId === 'reply-document'
      ? {
          searchDocumentId, waMessageId: 'reply-row', waMsgId: 'raw-reply-message-id', chatId: 'retired@g.us',
          authorWid: 'reply-author@s.whatsapp.net', fromMe: false, timestamp: replyTimestamp, messageType: 'chat',
          bodyText: 'Reply', mentions: [], reactions: [], objectStateEvents: [], hasMedia: false, media: [],
          replyTo: { messageId: 'raw-target-message-id', bodyText: 'untrusted stored quote', messageType: 'chat', hasMedia: false }
        }
      : {
          searchDocumentId, waMessageId: 'target-row', waMsgId: 'raw-target-message-id', chatId: 'retired@g.us',
          authorWid: 'target-author@s.whatsapp.net',
          authorIdentity: { identityId: 'target-principal', displayName: 'Target Author', wids: ['target-author@s.whatsapp.net'], lids: [], aliases: [] },
          fromMe: false, timestamp: targetTimestamp, messageType: 'document', bodyText: 'Report for @872',
          mentions: [{ wid: '872345678901@lid', token: '@872', start: 11, length: 4,
            identity: { identityId: 'mentioned-principal', displayName: 'David', wids: [], lids: ['872345678901@lid'], aliases: [] } }],
          reactions: [], objectStateEvents: [], hasMedia: true, media: []
        });
    exporter.exportAuthorizedMessages.mockResolvedValue({ buffer: Buffer.from('<html>quote</html>') });

    await service.read(request({ op: 'view', selection: { unitId: 'scope' }, chatId: 'retired',
      since: replyTimestamp.toISOString(), includeTimelineEvents: true }));

    const exported = exporter.exportAuthorizedMessages.mock.calls[0]?.[0];
    const originalWhere = db.waMessage.findMany.mock.calls[0]?.[0];
    expect(JSON.stringify(originalWhere)).not.toContain(replyTimestamp.toISOString());
    expect(JSON.stringify(originalWhere)).toContain('2026-09-01T00:00:00.000Z');
    expect(exported.messages[0].replyTo).toMatchObject({
      messageId: 'target-document', bodyText: 'Report for @David', messageType: 'document', hasMedia: true,
      authorIdentity: { displayName: 'Target Author', wids: [], lids: [], aliases: [] }
    });
    expect(archive.getMessageDetails).toHaveBeenCalledTimes(2);
    expect(JSON.stringify(exported.messages)).not.toMatch(/raw-target-message-id|raw-reply-message-id|target-author@s.whatsapp.net|872345678901/);
  });
  it('adds the chat-wide media total only when a compatible viewer requests it', async () => {
    const { db, exporter, service } = harness();
    db.waMessageSearchDocument.count.mockResolvedValueOnce(10).mockResolvedValueOnce(3);
    exporter.exportAuthorizedMessages.mockResolvedValue({ buffer: Buffer.from('<html></html>') });
    const result = await service.read(request({ op: 'view', selection: { unitId: 'scope' }, chatId: 'retired', includeMediaTotal: true }));
    expect(result).toMatchObject({ body: { total: 10, mediaTotal: 3 } });
    expect(db.waMessageSearchDocument.count.mock.calls[1]?.[0]).toMatchObject({
      where: { AND: expect.arrayContaining([expect.objectContaining({ message: { is: { hasMedia: true } } })]) }
    });
  });
  it('paginates all media-bearing messages independently and renders every availability state', async () => {
    const { db, archive, exporter, service } = harness();
    const rows = ['retained', 'oversized', 'expired', 'missing'].map((id, index) => ({
      id, timestamp: new Date(Date.UTC(2026, 7, 4 - index)), paginationTimestamp: new Date(Date.UTC(2026, 7, 4 - index))
    }));
    db.waMessageSearchDocument.count.mockResolvedValue(4);
    db.waMessageSearchDocument.findMany.mockResolvedValue(rows as never);
    archive.getMessageDetail.mockImplementation(async ({ searchDocumentId }) => ({
      searchDocumentId, waMessageId: `row-${searchDocumentId}`, waMsgId: `transport-${searchDocumentId}`,
      chatId: 'retired@g.us', authorWid: '111@c.us',
      authorIdentity: { identityId: 'identity', displayName: 'Alex', wids: ['111@c.us'] },
      timestamp: rows.find(row => row.id === searchDocumentId)!.timestamp,
      messageType: 'image', bodyText: searchDocumentId, fromMe: false, hasMedia: true,
      media: [], mentions: [], reactions: []
    }));
    db.waMessageMedia.findMany.mockResolvedValue([
      { id: 'media-retained', filename: 'retained.jpg', mimeType: 'image/jpeg', sizeBytes: 10, sha256: 'a',
        storageKey: 'retained', retentionClass: 'INDEFINITE', expiresAt: null, storedAt: rows[0]!.timestamp,
        redactedAt: null, message: { searchDocument: { id: 'retained' } } },
      { id: 'media-oversized', filename: 'large.mp4', mimeType: 'video/mp4', sizeBytes: 30 * 1024 * 1024, sha256: 'b',
        storageKey: null, retentionClass: 'METADATA_ONLY', expiresAt: null, storedAt: rows[1]!.timestamp,
        redactedAt: null, message: { searchDocument: { id: 'oversized' } } },
      { id: 'media-expired', filename: 'expired.mp4', mimeType: 'video/mp4', sizeBytes: 20, sha256: 'c',
        storageKey: null, retentionClass: 'BULKY_90_DAYS', expiresAt: new Date('2026-01-01'), storedAt: rows[2]!.timestamp,
        redactedAt: new Date('2026-01-01'), message: { searchDocument: { id: 'expired' } } }
    ] as never);
    exporter.exportAuthorizedMessages.mockResolvedValue({ buffer: Buffer.from('<html>media page</html>') });

    const result = await service.read(request({ op: 'media-view', selection: { unitId: 'scope' }, chatId: 'retired', pageSize: 4,
      presentation: 'embedded', order: 'desc' }));
    expect(result).toMatchObject({ body: { total: 4, html: '<html>media page</html>' } });
    expect(db.waMessageSearchDocument.findMany).toHaveBeenCalledWith(expect.objectContaining({
      take: 5,
      where: { AND: expect.arrayContaining([expect.objectContaining({ AND: expect.arrayContaining([
        expect.objectContaining({ message: { is: { hasMedia: true } } })
      ]) })]) }
    }));
    const exported = exporter.exportAuthorizedMessages.mock.calls[0]?.[0];
    expect(exported).toMatchObject({
      mediaBrowser: true,
      presentation: 'embedded',
      viewerIdentityIds: ['identity']
    });
    expect(exported.messages.map((message: { media?: Array<{ availability?: string }> }) => message.media?.[0]?.availability))
      .toEqual(['retained', 'oversized', 'expired', 'capture_missing']);
  });
  it('binds media cursors to media filters and never accepts them in message history', async () => {
    const { db, archive, exporter, service } = harness();
    const rows = ['one', 'two', 'three'].map((id, index) => ({
      id, timestamp: new Date(Date.UTC(2026, 7, 3 - index)), paginationTimestamp: new Date(Date.UTC(2026, 7, 3 - index))
    }));
    db.waMessageSearchDocument.count.mockResolvedValue(3);
    db.waMessageSearchDocument.findMany.mockResolvedValue(rows as never);
    archive.getMessageDetail.mockImplementation(async ({ searchDocumentId }) => ({
      searchDocumentId, waMessageId: searchDocumentId, waMsgId: searchDocumentId, chatId: 'retired@g.us',
      timestamp: rows.find(row => row.id === searchDocumentId)!.timestamp, messageType: 'image', bodyText: '',
      fromMe: false, hasMedia: true, media: [], mentions: [], reactions: []
    }));
    exporter.exportAuthorizedMessages.mockResolvedValue({ buffer: Buffer.from('<html></html>') });
    const first = await service.read(request({ op: 'media-view', selection: { unitId: 'scope' }, chatId: 'retired', pageSize: 2 }));
    if (first.kind !== 'json' || !('pageInfo' in first.body)) throw new Error('missing page');
    expect(first.body.pageInfo.hasNextPage).toBe(true);
    await expect(service.read(request({ op: 'view', selection: { unitId: 'scope' }, chatId: 'retired', pageSize: 2,
      cursor: first.body.pageInfo.nextCursor }))).rejects.toMatchObject({ publicCode: 'invalid_cursor' });
  });
  it('rechecks access after rendering a rich page and discards it on revocation', async () => {
    const { db, exporter, service } = harness();
    exporter.exportAuthorizedMessages.mockImplementation(async () => {
      db.federatedSubjectLink.findMany.mockResolvedValue([]);
      return { buffer: Buffer.from('<html>must not escape</html>') };
    });
    await expect(service.read(request({ op: 'view', selection: { unitId: 'scope' }, chatId: 'retired' }))).rejects.toMatchObject({ statusCode: 404 });
  });
  it('uses exact verified central subject and exact enabled deployment units, with no bot administrator override', async () => {
    const { db, service } = harness();
    const response = await service.read(request({ op: 'catalog' }));
    expect(response).toMatchObject({ kind: 'json', body: { schemaVersion: 1, units: [{ id: 'scope' }], personal: { available: true } } });
    // Topomare's site sends topomareUserId; the lookup matches it as the generic account id or the legacy column.
    expect(db.federatedSubjectLink.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      issuer: actor.issuer, subject: actor.subject,
      OR: [{ accountId: actor.topomareUserId }, { topomareUserId: actor.topomareUserId }],
      revokedAt: null, verifiedAt: expect.any(Object) }) }));
    expect(db.unit.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: { id: { in: ['scope'] }, whatsAppAccountId: 'account', kind: { not: 'BOT' } } }));
    expect(db.groupRegistry.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ runtimeBindingId: 'runtime', standsAside: false, enrollmentStatus: 'ENROLLED' }) }));
  });
  it('rejects stale persisted membership when the current participant snapshot removes the actor', async () => {
    const { service } = harness(async () => ['different-identity']);
    await expect(service.read(request({ op: 'messages', selection: { unitId: 'scope' }, chatId: 'retired' }))).rejects.toMatchObject({ statusCode: 404 });
  });
  it('rechecks revoked central links on the next request', async () => {
    const { db, service } = harness();
    await service.read(request({ op: 'catalog' }));
    db.federatedSubjectLink.findMany.mockResolvedValueOnce([]);
    await expect(service.read(request({ op: 'messages', selection: { unitId: 'scope' }, chatId: 'retired' }))).rejects.toMatchObject({ statusCode: 404 });
    expect(db.waMessageSearchDocument.findMany).not.toHaveBeenCalled();
  });
  it('denies a private chat substituted into an authorized group selection before any archive read', async () => {
    const { db, service, archive } = harness();
    db.waChat.findFirst.mockResolvedValueOnce({ id: 'private', chatId: 'victim@c.us', context: 'PRIVATE', displayName: 'Victim', group: null });
    await expect(service.read(request({ op: 'message', selection: { unitId: 'scope' }, chatId: 'private', messageId: 'secret' }))).rejects.toMatchObject({ statusCode: 404 });
    expect(archive.getMessageDetail).not.toHaveBeenCalled();
  });
  it('uses a cutoff in the database predicate before search, counts and paging for retired history', async () => {
    const { db, service } = harness();
    await service.read(request({ op: 'messages', selection: { unitId: 'scope' }, chatId: 'retired', query: 'needle' }));
    const where = db.waMessageSearchDocument.count.mock.calls[0]?.[0];
    expect(JSON.stringify(where)).toContain('2026-09-01T00:00:00.000Z');
    expect(JSON.stringify(where)).toContain('retired@g.us');
    expect(JSON.stringify(where)).toContain('runtime');
    expect(JSON.stringify(where)).toContain('needle');
  });
  it('denies media without reading its binary when its parent row is unavailable', async () => {
    const { service, archive } = harness();
    await expect(service.read(request({ op: 'media', selection: { unitId: 'scope' }, chatId: 'retired', mediaId: 'foreign-media' }))).rejects.toMatchObject({ statusCode: 404 });
    expect(archive.getMediaDownload).not.toHaveBeenCalled();
  });

  it('offers a retained sticker without loading replies, reactions, or a second authorization', async () => {
    const { db, service, archive } = harness();
    const sha = 'a'.repeat(64);
    const calls: Array<{ intent: string }> = [];
    db.waMessageSearchDocument.findFirst.mockResolvedValueOnce({
      id: 'sticker-doc', timestamp: new Date('2026-08-01T00:00:00Z'), fromMe: false, messageType: 'sticker', bodyText: '',
      message: { waMsgId: 'false_retired@g.us_STANZA', payloadJson: null, media: [{
        id: 'media-1', filename: 'one.webp', mimeType: 'image/webp', sha256: sha, storageKey: 'kept', expiresAt: null, redactedAt: null, sizeBytes: 12
      }] }
    });
    service.setArchivedStickerHost({
      async coveredGroup() { return { groupId: 'group', groupWid: 'retired@g.us', managementMode: 'MANAGE' }; },
      async currentMembers() { return ['identity']; },
      async deliveryChatId(identityId) { return `${identityId}@lid`; },
      async plugin(input) { calls.push(input); return { result: 'offered' }; }
    });
    const response = await service.read(request({ op: 'message', selection: { unitId: 'scope' }, chatId: 'retired', messageId: 'sticker-doc', locale: 'pt-PT' }));
    expect(response).toMatchObject({ kind: 'json', body: { schemaVersion: 1, actions: [{ id: 'send-sticker', label: 'Envia-me este autocolante' }] } });
    expect(archive.getMessageDetail).not.toHaveBeenCalled();
    expect(archive.getMessageDetails).not.toHaveBeenCalled();
    expect(db.federatedSubjectLink.findMany).toHaveBeenCalledTimes(1);
    expect(calls).toEqual([expect.objectContaining({ intent: 'offer', sha256: sha, deliveryChatId: 'identity@lid' })]);
  });

  it('sends a sticker pack from the retained WebP files without a second plugin offer', async () => {
    const { db, service, archive } = harness(undefined, {
      windows: [{ chatId: 'retired@g.us', runtimeBindingId: 'employer', validFrom: null, validUntil: new Date('2026-09-01T00:00:00Z') }]
    });
    const sha = 'b'.repeat(64);
    const calls: Array<{ intent: string; name?: string }> = [];
    db.waMessageSearchDocument.findFirst.mockResolvedValue({
      id: 'pack-doc', runtimeBindingId: 'employer', timestamp: new Date('2026-08-01T00:00:00Z'), fromMe: false, messageType: 'sticker_pack', bodyText: 'Linha',
      message: {
        waMsgId: 'false_retired@g.us_PACK',
        payloadJson: { version: 1, kind: 'sticker_pack', stickerPack: { name: 'Linha', stickers: [{ fileName: 'one.webp' }] } },
        media: [{ id: 'pack-1', filename: 'one.webp', mimeType: 'image/webp', sha256: sha, storageKey: 'kept', expiresAt: null, redactedAt: null, sizeBytes: 12 }]
      }
    });
    const authorizedMedia = vi.fn();
    const withAuthorizedMedia = <T>(media: AuthorizedArchivedStickerMedia, decide: () => Promise<T>) => {
      authorizedMedia(media);
      return decide();
    };
    service.setArchivedStickerHost({
      withAuthorizedMedia,
      async coveredGroup() { return { groupId: 'group', groupWid: 'retired@g.us', managementMode: 'ASSIST' }; },
      async currentMembers() { return ['identity']; },
      async deliveryChatId(identityId) { return `${identityId}@lid`; },
      async plugin() { throw new Error('a pack must not use the single-sticker action'); },
      async pluginPack(input) { calls.push(input); return { result: 'sent' }; }
    });
    await expect(service.read(request({ op: 'send-sticker', selection: { unitId: 'scope' }, chatId: 'retired', messageId: 'pack-doc' })))
      .resolves.toMatchObject({ body: { result: 'refused' } });
    expect(calls).toHaveLength(0);
    const response = await service.read(request({ op: 'send-sticker-pack', selection: { unitId: 'scope' }, chatId: 'retired', messageId: 'pack-doc' }));
    expect(response).toEqual({ kind: 'json', body: { schemaVersion: 1, result: 'sent' } });
    expect(archive.getMessageDetails).not.toHaveBeenCalled();
    expect(calls.map((call) => call.intent)).toEqual(['send']);
    expect(calls[0]).toMatchObject({ name: 'Linha', stickers: [{ mediaId: 'pack-1', sha256: sha }] });
    expect(authorizedMedia).toHaveBeenCalledWith({ archiveBindingId: 'employer', unitId: 'scope',
      archiveChatId: 'retired@g.us', mediaIds: new Set(['pack-1']) });
  });
});

describe('archive actor identity (Core API 0.3.53)', () => {
  it('accepts a generic accountId as well as the Topomare topomareUserId, and requires one of them', async () => {
    const { chatArchiveWebRequestSchema } = await import('../src/platform/chatArchive/chatArchiveWebContracts');
    const base = { schemaVersion: 1, op: 'catalog', actor: { issuer: 'https://id.example/realms/x', subject: 's' } } as const;
    expect(chatArchiveWebRequestSchema.safeParse({ ...base, actor: { ...base.actor, accountId: 'user-42' } }).success).toBe(true);
    expect(chatArchiveWebRequestSchema.safeParse({ ...base, actor: { ...base.actor, topomareUserId: '2d6f9204-3713-4f98-8b7d-4d94762bde88' } }).success).toBe(true);
    expect(chatArchiveWebRequestSchema.safeParse(base).success).toBe(false);
  });
});
