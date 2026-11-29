import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ChatArchiveWebService } from '../src/platform/chatArchive/chatArchiveWebService';
import { ChatArchiveService } from '../src/platform/chatArchive/chatArchiveService';
import { ChatArchiveExportService } from '../src/platform/chatArchive/chatArchiveExportService';
import { ChatArchiveAccessService } from '../src/platform/chatArchive/chatArchiveAccessService';
import { legacyStandingConfinements } from '../src/platform/governance/standing/legacyStandingConfinements';
import { MemberStandingService } from '../src/platform/governance/standing/memberStandingService';

const url = process.env.WABP_ARCHIVE_POSTGRES_TEST_DATABASE_URL;
const database = url ? describe : describe.skip;
const issuer = 'https://id.example/realms/topomare';
const past = new Date('2020-01-01T00:00:00.000Z');
const now = new Date('2040-01-01T00:00:00.000Z');

database('member standings with PostgreSQL', () => {
  let db: PrismaClient;
  const accounts: string[] = [];
  beforeAll(() => { db = new PrismaClient({ datasourceUrl: url! }); });
  afterAll(async () => {
    for (const id of accounts) {
      await db.waChatArchiveScopeLink.deleteMany({ where: { whatsAppAccountId: id } });
      await db.whatsAppAccount.delete({ where: { id } });
    }
    await db.$disconnect();
  });

  async function fixture(options: { legacyMembers?: string[] } = {}) {
    const id = `standing-${randomUUID()}`; accounts.push(id);
    const identity = await db.waIdentity.create({ data: { wid: `${id}@c.us`, displayName: 'Suspended person' } });
    await db.whatsAppAccount.create({ data: { id, sessions: { create: { id, localAuthPath: `/unused/${id}` } } } });
    await db.runtimeBinding.create({ data: { id, whatsAppAccountId: id, whatsAppSessionId: id } });
    const actor = { issuer, subject: id, topomareUserId: randomUUID() };
    await db.federatedSubjectLink.create({ data: { ...actor, identityId: identity.id, verifiedAt: past } });
    const scope = await db.scope.create({ data: { whatsAppAccountId: id, kind: 'COMMUNITY_LIKE', name: 'Standalone or community',
      pluginInstances: { create: { pluginId: 'official.workspace-connector', enabled: true } } } });
    const group = await db.groupRegistry.create({ data: { runtimeBindingId: id, chatId: `${id}-hidden@g.us`, displayName: 'Hidden history',
      enrollmentStatus: 'ENROLLED', participantSyncStatus: 'success', participantsSyncedAt: now, scopes: { create: { scopeId: scope.id } } } });
    await db.groupCommunityMetadata.create({ data: { groupId: group.id, linkedParentChatId: `${id}-parent@g.us`, isCommunity: false,
      isCommunityAnnounce: false, isHidden: true, visibilityObservedAt: now, metadataSource: 'whatsmeow.GetGroupInfo',
      metadataKeysJson: ['isHidden'], observedAt: now } });
    const membership = await db.identityAccessRecord.create({ data: { runtimeBindingId: id, identityId: identity.id,
      plane: 'GROUP_MEMBER', sourceKind: 'MANAGED_GROUP_MEMBER', groupId: group.id, active: true } });
    const other = await db.groupRegistry.create({ data: { runtimeBindingId: id, chatId: `${id}-other@g.us`, displayName: 'Not joined',
      enrollmentStatus: 'ENROLLED', scopes: { create: { scopeId: scope.id } } } });
    const chat = await db.waChat.create({ data: { runtimeBindingId: id, chatId: group.chatId, context: 'GROUP', displayName: 'Hidden history', groupId: group.id } });
    const standings = new MemberStandingService(db, id, id);
    const archive = new ChatArchiveService(db, id, { runtimeBindingId: id, mediaStore: { read: async () => null, write: async () => 'unused', delete: async () => {} } });
    const exporter = new ChatArchiveExportService(archive, new ChatArchiveAccessService(db, id, id));
    const service = new ChatArchiveWebService({ allowLegacyV1: true, installationId: 'installation', db, archive, exporter,
      whatsAppAccountId: id, runtimeBindingId: id, issuer, allowedScopeIds: [scope.id], now: () => now, confinements: { confinementsFor: legacyStandingConfinements(standings) },
      ...(options.legacyMembers ? { currentMemberIdentityIdsForScope: async () => options.legacyMembers! } : {}) });
    const request = (extra: object) => ({ schemaVersion: 1, actor, selection: { scopeId: scope.id }, chatId: chat.id, ...extra });
    async function message(text: string, timestamp = past) {
      const stored = await db.waMessage.create({ data: { runtimeBindingId: id, chatId: chat.chatId, authorWid: identity.wid,
        waMsgId: randomUUID(), timestamp, messageType: 'chat' } });
      await db.waMessageSearchDocument.create({ data: { waMessageId: stored.id, runtimeBindingId: id, chatId: chat.chatId,
        authorWid: identity.wid, timestamp, messageType: 'chat', bodyText: text, searchText: text, bodyLength: text.length } });
    }
    return { id, identity, scope, group, other, membership, chat, standings, service, request, message,
      authorization: { installationId: 'installation', identityIds: [identity.id], scopeIds: [scope.id], expiresAt: '2040-01-01T00:05:00Z' } };
  }

  it('captures held groups once per case, replaces other cases and clears them', async () => {
    const f = await fixture();
    const first = await f.standings.setStanding({ pluginId: 'test.moderation', scopeId: f.scope.id, identityId: f.identity.id,
      standing: 'suspended', caseRef: 'case-1', reason: 'flood', endsAt: now });
    expect(first).toEqual({ status: 'recorded', retainedGroupIds: [f.group.id] });

    // Removal deactivates the membership; replaying the case keeps the captured groups.
    await db.identityAccessRecord.update({ where: { id: f.membership.id }, data: { active: false } });
    await expect(f.standings.setStanding({ pluginId: 'test.moderation', scopeId: f.scope.id, identityId: f.identity.id,
      standing: 'suspended', caseRef: 'case-1', reason: 'flood', endsAt: now })).resolves.toEqual({ status: 'unchanged', retainedGroupIds: [f.group.id] });

    await f.standings.setStanding({ pluginId: 'test.moderation', scopeId: f.scope.id, identityId: f.identity.id,
      standing: 'expelled', caseRef: 'case-2', reason: 'spam' });
    expect((await f.standings.activeStandingsForScope(f.scope.id)).map(s => [s.caseRef, s.standing])).toEqual([['case-2', 'expelled']]);

    await expect(f.standings.clearStanding({ pluginId: 'test.moderation', scopeId: f.scope.id, identityId: f.identity.id, caseRef: 'case-2' }))
      .resolves.toBe('cleared');
    await expect(f.standings.clearStanding({ pluginId: 'test.moderation', scopeId: f.scope.id, identityId: f.identity.id, caseRef: 'case-2' }))
      .resolves.toBe('unchanged');
    expect(await f.standings.activeStandingsForScope(f.scope.id)).toEqual([]);
    await expect(f.standings.setStanding({ pluginId: 'other.plugin', scopeId: f.scope.id, identityId: f.identity.id,
      standing: 'suspended', caseRef: 'case-1', reason: 'x' })).resolves.toMatchObject({ status: 'recorded', retainedGroupIds: [] });
  });

  it('keeps a suspended viewer reading held hidden groups, live, and shuts out an expelled one', async () => {
    const f = await fixture();
    await f.message('before suspension');
    await f.standings.setStanding({ pluginId: 'test.moderation', scopeId: f.scope.id, identityId: f.identity.id,
      standing: 'suspended', caseRef: 'case-1', reason: 'flood' });
    await db.identityAccessRecord.update({ where: { id: f.membership.id }, data: { active: false } });
    await f.message('during suspension', new Date('2030-01-01T00:00:00.000Z'));

    const read = (extra: object) => f.service.read({ schemaVersion: 2, request: f.request(extra), authorization: f.authorization });
    await expect(read({ op: 'messages' })).resolves.toMatchObject({ body: { total: 2 } });

    await f.standings.setStanding({ pluginId: 'test.moderation', scopeId: f.scope.id, identityId: f.identity.id,
      standing: 'expelled', caseRef: 'case-2', reason: 'spam' });
    await expect(read({ op: 'messages' })).rejects.toMatchObject({ statusCode: 404 });
    const { chatId: _chatId, selection: _selection, ...catalog } = f.request({ op: 'catalog' });
    await expect(f.service.read({ schemaVersion: 2, request: catalog, authorization: f.authorization }))
      .resolves.toMatchObject({ body: { scopes: [] } });
  });

  it('adds suspended viewers on local legacy reads that check current membership', async () => {
    const f = await fixture({ legacyMembers: [] });
    await f.message('legacy history');
    await expect(f.service.read(f.request({ op: 'messages' }))).rejects.toMatchObject({ statusCode: 404 });
    await f.standings.setStanding({ pluginId: 'test.moderation', scopeId: f.scope.id, identityId: f.identity.id,
      standing: 'suspended', caseRef: 'case-1', reason: 'flood' });
    await expect(f.service.read(f.request({ op: 'messages' }))).resolves.toMatchObject({ body: { total: 1 } });
  });
});
