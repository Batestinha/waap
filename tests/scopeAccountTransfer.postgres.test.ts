import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ScopeManager } from '../src/platform/governance/scopes/scopeManager';
import {
  applyScopeAccountTransfer,
  planScopeAccountTransfer,
  rollbackScopeAccountTransfer
} from '../src/platform/governance/scopes/scopeAccountTransfer';

const url = process.env.WABP_ARCHIVE_POSTGRES_TEST_DATABASE_URL;
const database = url ? describe : describe.skip;
const COVERAGE_PLUGIN = 'test.coverage';

database('scope account transfer with PostgreSQL', () => {
  let db: PrismaClient;
  const accounts: string[] = [];
  beforeAll(() => { db = new PrismaClient({ datasourceUrl: url! }); });
  afterAll(async () => {
    await db.assistantScopePersonality.deleteMany({ where: { ownerBot: { whatsAppAccountId: { in: accounts } } } });
    await db.bot.deleteMany({ where: { whatsAppAccountId: { in: accounts } } });
    for (const id of accounts) {
      await db.waChatArchiveScopeLink.deleteMany({ where: { whatsAppAccountId: id } });
      await db.botProfile.deleteMany({ where: { whatsAppAccountId: id } });
      await db.whatsAppAccount.delete({ where: { id } }).catch(() => undefined);
    }
    await db.$disconnect();
  });

  async function account(label: string, desiredRunning = false) {
    const id = `xfer-${label}-${randomUUID()}`; accounts.push(id);
    const bot = await db.waIdentity.create({ data: { wid: `${id}@c.us`, displayName: label } });
    await db.whatsAppAccount.create({ data: { id, identityId: bot.id, sessions: { create: { id, localAuthPath: `/unused/${id}` } } } });
    await db.runtimeBinding.create({ data: { id, whatsAppAccountId: id, whatsAppSessionId: id, desiredRunning } });
    const owner = await db.bot.create({ data: { name: label, whatsAppAccountId: id } });
    return { accountId: id, bindingId: id, botIdentityId: bot.id, owner: owner.id };
  }

  async function community(source: Awaited<ReturnType<typeof account>>) {
    const tag = randomUUID();
    const scope = await db.botProfile.create({ data: { whatsAppAccountId: source.accountId, kind: 'GROUP_BUNDLE', memberCollection: true, name: 'Community',
      pluginInstances: { create: { pluginId: 'test.events', enabled: true, configJson: { kept: true } } } } });
    const root = await db.groupRegistry.create({ data: { runtimeBindingId: source.bindingId, chatId: `${tag}-root@g.us`, displayName: 'Root',
      enrollmentStatus: 'ENROLLED', managementMode: 'MANAGE', communityMetadata: { create: { isCommunity: true, metadataSource: 'test', metadataKeysJson: [] } } } });
    const child = await db.groupRegistry.create({ data: { runtimeBindingId: source.bindingId, chatId: `${tag}-child@g.us`, displayName: 'Child',
      enrollmentStatus: 'ENROLLED', managementMode: 'MANAGE', communityMetadata: { create: { linkedParentChatId: root.chatId, metadataSource: 'test', metadataKeysJson: [] } } } });
    // A migrated profile and its independent unit may retain the same identifier.
    await db.unit.create({ data: { id: scope.id, kind: 'COMMUNITY', name: 'Community', whatsAppAccountId: source.accountId, rootChatId: root.chatId,
      chats: { create: [{ chatId: root.chatId, origin: 'ROOT' }, { chatId: child.chatId, origin: 'GOVERNOR_DERIVED', derivedByPluginId: COVERAGE_PLUGIN }] } } });
    await db.chatProfile.create({ data: { botProfileId: scope.id, groupId: root.id, directlyAttached: true } });
    await db.chatProfile.create({ data: { botProfileId: scope.id, groupId: child.id, directlyAttached: false, inheritedFromCommunityGroupId: root.id,
      derivedByPluginId: COVERAGE_PLUGIN, derivedAt: new Date() } });
    await db.topologyCoverageGrant.create({ data: { runtimeBindingId: source.bindingId, rootGroupId: root.id, pluginId: COVERAGE_PLUGIN, enabled: true, source: 'operator' } });
    await db.localePreference.create({ data: { whatsAppAccountId: source.accountId, subjectKind: 'SCOPE', subjectId: scope.id, locale: 'pt-PT' } });
    const member = await db.waIdentity.create({ data: { wid: `${tag}-member@c.us` } });
    await db.accessRestriction.create({ data: { runtimeBindingId: source.bindingId, pluginId: 'test.moderation', ref: `case-${tag}`, capability: 'chat-archive.read',
      scopeId: scope.id, identityId: member.id, allowedGroupIds: [child.id], reason: 'test', startedAt: new Date(), active: true } });
    await db.identityAccessRecord.create({ data: { runtimeBindingId: source.bindingId, identityId: member.id, plane: 'GROUP_MEMBER',
      sourceKind: 'MANAGED_GROUP_MEMBER', scopeId: scope.id, groupId: child.id, active: true } });
    await db.assistantScopePersonality.create({ data: { ownerBotId: source.owner, unitId: scope.id, mode: 'PAUSED' } });
    return { scope, root, child, member };
  }

  it('moves a community to another bot account and keeps its ID, links and settings', async () => {
    const source = await account('source');
    const target = await account('target', true);
    const { scope, root, child, member } = await community(source);
    // The target bot already knows the root (it was added there); the child it has not seen yet.
    const knownRoot = await db.groupRegistry.create({ data: { runtimeBindingId: target.bindingId, chatId: root.chatId, displayName: 'Root',
      enrollmentStatus: 'DISCOVERED', managementMode: 'OBSERVE' } });

    const plan = await planScopeAccountTransfer(db, { scopeId: scope.id, toBindingId: target.bindingId });
    expect(plan.blockers).toEqual([]);
    expect(plan.groups.map((group) => [group.displayName, Boolean(group.targetGroupId)])).toEqual([['Child', false], ['Root', true]]);
    expect(plan.rekeyed).toEqual({ accessRestrictions: 1, actionRateLimits: 0 });
    expect(plan.dropped.identityAccessRecords).toBe(1);

    const receipt = await applyScopeAccountTransfer(db, { scopeId: scope.id, toBindingId: target.bindingId, fingerprint: plan.fingerprint,
      actor: 'agent:test', reason: 'test' });

    expect(receipt.succeededSource).toBe(true);
    expect((await db.unit.findUniqueOrThrow({ where: { id: scope.id } })).whatsAppAccountId).toBe(target.accountId);
    expect((await db.botProfile.findUniqueOrThrow({ where: { id: scope.id } })).whatsAppAccountId).toBe(source.accountId);
    const links = await db.chatProfile.findMany({ where: { botProfileId: scope.id }, include: { group: true } });
    expect(links.every((link) => link.group.runtimeBindingId === target.bindingId)).toBe(true);
    const targetChild = links.find((link) => link.group.chatId === child.chatId)!;
    expect(targetChild).toMatchObject({ inheritedFromCommunityGroupId: knownRoot.id, derivedByPluginId: COVERAGE_PLUGIN,
      group: { enrollmentStatus: 'ENROLLED', managementMode: 'MANAGE' } });
    expect(await db.groupCommunityMetadata.findUnique({ where: { groupId: targetChild.groupId } })).toMatchObject({ linkedParentChatId: root.chatId });
    expect(await db.groupRegistry.findUniqueOrThrow({ where: { id: knownRoot.id } })).toMatchObject({ enrollmentStatus: 'ENROLLED', managementMode: 'MANAGE' });
    expect(await db.groupRegistry.findUniqueOrThrow({ where: { id: root.id } })).toMatchObject({ managementMode: 'OBSERVE' });
    expect(await db.topologyCoverageGrant.findMany({ where: { rootGroupId: { in: [root.id, knownRoot.id] } }, orderBy: { runtimeBindingId: 'asc' } }))
      .toEqual(expect.arrayContaining([
        expect.objectContaining({ rootGroupId: root.id, enabled: false }),
        expect.objectContaining({ rootGroupId: knownRoot.id, enabled: true, pluginId: COVERAGE_PLUGIN })
      ]));
    expect(await db.localePreference.findFirst({ where: { subjectId: scope.id } })).toMatchObject({ whatsAppAccountId: source.accountId });
    expect(await db.accessRestriction.findFirst({ where: { scopeId: scope.id } })).toMatchObject({ runtimeBindingId: target.bindingId,
      allowedGroupIds: [targetChild.groupId] });
    expect(await db.identityAccessRecord.count({ where: { scopeId: scope.id } })).toBe(0);
    const originalVoice = await db.assistantScopePersonality.findUniqueOrThrow({ where: {
      ownerBotId_unitId: { ownerBotId: source.owner, unitId: scope.id } } });
    expect(await db.assistantScopePersonality.findUnique({ where: {
      ownerBotId_unitId: { ownerBotId: target.owner, unitId: scope.id } } })).toBeNull();
    expect(await db.pluginInstance.findFirst({ where: { botProfileId: scope.id } })).toMatchObject({ enabled: true, configJson: { kept: true } });
    // The archive triggers closed the source's links and opened the target's as the links moved.
    const archive = await db.waChatArchiveScopeLink.findMany({ where: { scopeId: scope.id, chatId: child.chatId } });
    expect(archive.filter((link) => link.runtimeBindingId === source.bindingId).every((link) => link.validUntil !== null)).toBe(true);
    expect(archive.filter((link) => link.runtimeBindingId === target.bindingId && link.validUntil === null)).toHaveLength(1);

    await rollbackScopeAccountTransfer(db, { transferId: receipt.transferId, actor: 'agent:test', reason: 'test rollback' });
    expect((await db.botProfile.findUniqueOrThrow({ where: { id: scope.id } })).whatsAppAccountId).toBe(source.accountId);
    const back = await db.chatProfile.findMany({ where: { botProfileId: scope.id }, include: { group: true } });
    expect(back.every((link) => link.group.runtimeBindingId === source.bindingId)).toBe(true);
    expect(back.find((link) => link.group.chatId === child.chatId)?.inheritedFromCommunityGroupId).toBe(root.id);
    expect(await db.groupRegistry.findUniqueOrThrow({ where: { id: root.id } })).toMatchObject({ managementMode: 'MANAGE' });
    expect(await db.groupRegistry.findUniqueOrThrow({ where: { id: knownRoot.id } })).toMatchObject({ enrollmentStatus: 'DISCOVERED', managementMode: 'OBSERVE' });
    expect(await db.topologyCoverageGrant.findFirstOrThrow({ where: { rootGroupId: root.id } })).toMatchObject({ enabled: true });
    expect(await db.topologyCoverageGrant.count({ where: { rootGroupId: knownRoot.id } })).toBe(0);
    expect(await db.accessRestriction.findFirst({ where: { scopeId: scope.id } })).toMatchObject({ runtimeBindingId: source.bindingId, allowedGroupIds: [child.id] });
    expect(await db.assistantScopePersonality.findUnique({ where: { id: originalVoice.id } }))
      .toMatchObject({ ownerBotId: source.owner, unitId: scope.id, mode: 'PAUSED' });
    expect(await db.assistantVoiceAssignment.count({ where: { scopeId: scope.id } })).toBe(0);
    expect(await db.waChatArchiveScopeLink.count({ where: { scopeId: scope.id, runtimeBindingId: source.bindingId, chatId: child.chatId, validUntil: null } })).toBe(1);
    expect(await db.waChatArchiveScopeLink.count({ where: { scopeId: scope.id, runtimeBindingId: target.bindingId, validUntil: null } })).toBe(0);
    expect(member.id).toBeTruthy();
  });

  it('refuses while the source bot may still act, and when the scope changed since the plan', async () => {
    const source = await account('running', true);
    const target = await account('target2');
    const { scope } = await community(source);
    const running = await planScopeAccountTransfer(db, { scopeId: scope.id, toBindingId: target.bindingId });
    expect(running.blockers.join(' ')).toContain('Stop the source runtime');
    await db.runtimeBinding.update({ where: { id: source.bindingId }, data: { desiredRunning: false } });
    const plan = await planScopeAccountTransfer(db, { scopeId: scope.id, toBindingId: target.bindingId });
    expect(plan.blockers).toEqual([]);
    const extra = await db.groupRegistry.create({ data: { runtimeBindingId: source.bindingId, chatId: `${randomUUID()}@g.us`, displayName: 'Late',
      enrollmentStatus: 'ENROLLED', chatProfiles: { create: { botProfileId: scope.id } } } });
    await db.unitChat.update({ where: { chatId: extra.chatId }, data: { unitId: scope.id } });
    await expect(applyScopeAccountTransfer(db, { scopeId: scope.id, toBindingId: target.bindingId, fingerprint: plan.fingerprint,
      actor: 'agent:test', reason: 'test' })).rejects.toThrow('The unit changed after the plan was reviewed.');
  });

  it('refuses links the host derived without a plugin', async () => {
    const source = await account('legacy');
    const target = await account('target3');
    const { scope, child } = await community(source);
    await db.chatProfile.updateMany({ where: { botProfileId: scope.id, groupId: child.id }, data: { derivedByPluginId: null } });
    const plan = await planScopeAccountTransfer(db, { scopeId: scope.id, toBindingId: target.bindingId });
    expect(plan.blockers.join(' ')).toContain('convert the source');
  });

  it('preserves the target account’s own profile and the unit when a profile is later deleted', async () => {
    const source = await account('keep-source');
    const target = await account('keep-target');
    const { scope, root, child, member } = await community(source);
    const targetProfile = await db.botProfile.create({ data: { whatsAppAccountId: target.accountId, kind: 'SINGLE_GROUP', name: 'Target profile' } });
    const targetRoot = await db.groupRegistry.create({ data: { runtimeBindingId: target.bindingId, chatId: root.chatId, displayName: 'Root', standsAside: true,
      chatProfiles: { create: { botProfileId: targetProfile.id } } } });
    const plan = await planScopeAccountTransfer(db, { scopeId: scope.id, toBindingId: target.bindingId });
    const receipt = await applyScopeAccountTransfer(db, { scopeId: scope.id, toBindingId: target.bindingId, fingerprint: plan.fingerprint, actor: 'test', reason: 'test' });
    expect(await db.chatProfile.findMany({ where: { groupId: targetRoot.id }, select: { botProfileId: true } })).toEqual([{ botProfileId: targetProfile.id }]);
    await rollbackScopeAccountTransfer(db, { transferId: receipt.transferId, actor: 'test', reason: 'undo' });
    expect(await db.groupRegistry.findUniqueOrThrow({ where: { id: targetRoot.id } })).toMatchObject({ standsAside: true });
    const restriction = await db.accessRestriction.findFirstOrThrow({ where: { scopeId: scope.id, identityId: member.id } });
    await new ScopeManager(db, target.accountId).deleteScope(scope.id, { confirm: true });
    expect(await db.botProfile.findUnique({ where: { id: scope.id } })).toBeNull();
    expect(await db.unitChat.findUnique({ where: { chatId: child.chatId } })).toMatchObject({ unitId: scope.id, derivedByPluginId: COVERAGE_PLUGIN });
    expect(await db.accessRestriction.findUnique({ where: { id: restriction.id } })).toMatchObject({ scopeId: scope.id });
    expect(await db.assistantScopePersonality.findUnique({ where: {
      ownerBotId_unitId: { ownerBotId: source.owner, unitId: scope.id } } })).toMatchObject({ mode: 'PAUSED' });
  });
});
