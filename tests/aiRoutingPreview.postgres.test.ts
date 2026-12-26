import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, describe, expect, it } from 'vitest';
import { aiRoutingPreview } from '../src/platform/operatorConsole/aiRoutingPreview';
import { qualificationFingerprint, qualificationPrefix } from '../src/platform/i18n/routedTranslation';
import { corpusSha256 } from '../src/platform/i18n/translationQualification';
import { ASSISTANT_INSTALLATION_BUDGET_SETTING } from '../src/platform/nlAssistant/aiBudget';
import { conversationSetting, newConversationLearning } from '../src/platform/nlAssistant/personalityArchiveLearning';
import { semanticHumourSetting } from '../src/platform/nlAssistant/palhacoteCoreSemanticConfig';

// Dedicated, schema-only database. The test owns its fixtures and never contacts a provider.
const url = process.env.WABP_AI_ROUTING_TEST_DATABASE_URL;
describe.skipIf(!url)('AI route preview in PostgreSQL', () => {
  const db = new PrismaClient({ datasourceUrl: url ?? 'postgresql://unused@localhost:1/unused' });
  const now = new Date('2097-03-15T10:00:00Z');
  const bot = randomUUID(), account = randomUUID(), binding = randomUUID(), scope = randomUUID(), parent = randomUUID();
  const owner = randomUUID(), unit = randomUUID();
  const cloud = randomUUID(), local = randomUUID();
  const approvals: string[] = [];
  let ownsBudget = false;
  afterAll(async () => {
    await db.assistantUnitPersonality.deleteMany({ where: { ownerBotId: owner } });
    await db.unitAuthority.deleteMany({ where: { unitId: unit } });
    await db.unitProfile.deleteMany({ where: { unitId: unit } });
    await db.unit.deleteMany({ where: { id: unit } });
    await db.bot.deleteMany({ where: { id: owner } });
    await db.botProfile.deleteMany({ where: { id: { in: [scope, parent] } } });
    await db.whatsAppAccount.deleteMany({ where: { id: account } });
    await db.waIdentity.deleteMany({ where: { id: bot } });
    await db.assistantModelAccount.deleteMany({ where: { id: { in: [local, cloud] } } });
    await db.botSetting.deleteMany({ where: { key: { in: approvals } } });
    if (ownsBudget) await db.botSetting.delete({ where: { key: ASSISTANT_INSTALLATION_BUDGET_SETTING } });
    await db.$disconnect();
  });

  it('explains decisions using stored routes, approvals and quotas while leaving all usage counters untouched', async () => {
    const installation = await aiRoutingPreview(db, {}, now);
    expect(installation.scope).toBeNull();
    expect(installation.routes.every(row => row.accounts.length === 0)).toBe(true);
    await db.waIdentity.create({ data: { id: bot, wid: bot + '@c.us' } });
    await db.whatsAppAccount.create({ data: { id: account, identityId: bot } });
    const session = await db.whatsAppSession.create({ data: { id: binding, whatsAppAccountId: account, localAuthPath: '' } });
    await db.runtimeBinding.create({ data: { id: binding, whatsAppAccountId: account, whatsAppSessionId: session.id } });
    await db.botProfile.create({ data: { id: parent, kind: 'GROUP_BUNDLE', name: 'Parent', whatsAppAccountId: account } });
    await db.botProfile.create({ data: { id: scope, kind: 'GROUP_BUNDLE', name: 'Example scope', whatsAppAccountId: account, parentProfileId: parent } });
    await db.pluginInstance.create({ data: { pluginId: 'official.nl-assistant', botProfileId: parent, enabled: true,
      configJson: { enabled: true, model: { provider: 'openai' } } } });
    await db.bot.create({ data: { id: owner, name: 'Test', whatsAppAccountId: account,
      units: { create: { id: unit, kind: 'BOT', name: 'Self' } } } });
    await db.unitProfile.create({ data: { unitId: unit, profileId: scope } });
    await db.unitAuthority.create({ data: { unitId: unit, soloBotId: owner, defaultProfileId: scope, selfChatEnabled: true } });
    const scoped = (direction = {}) => aiRoutingPreview(db, { runtimeBindingId: binding, profileId: scope, ...direction }, now);
    await expect(aiRoutingPreview(db, { runtimeBindingId: 'another-bot', profileId: scope })).rejects.toMatchObject({ statusCode: 404 });
    await expect(aiRoutingPreview(db, { profileId: scope })).rejects.toThrow('Choose a bot and a Bot Profile');
    const usage = await db.assistantModelUsage.count(), quota = await db.pluginQuotaUsage.count();
    const cloudRow = await db.assistantModelAccount.create({ data: { id: cloud, label: 'Cloud account', provider: 'openai', accessType: 'api',
      model: cloud, position: 0, health: 'ready', encryptedCredential: 'test-secret-marker' } });
    const localRow = await db.assistantModelAccount.create({ data: { id: local, label: 'Local account', provider: 'ollama', accessType: 'api',
      model: local, modelInventory: { source: 'provider', models: [{ id: local, label: local }] }, position: 1, health: 'ready', encryptedCredential: 'test-secret-marker', conversationEnabled: false, enabled: false } });
    for (const row of [localRow, cloudRow]) {
      const key = qualificationPrefix('en', 'pt-PT') + qualificationFingerprint(row);
      await db.botSetting.create({ data: { key, valueJson: { corpusSha256, reportSha256: '0'.repeat(64), structural: 40,
        criticalErrors: 0, accepted: 40, reviewedBy: 'test', reviewedAt: now.toISOString() } } });
      approvals.push(key);
    }
    await db.assistantModelAccount.update({ where: { id: cloud }, data: { fastModel: 'unqualified-for-this-direction' } });
    const first = await scoped();
    expect(first.routes[1]?.accounts[0]).toMatchObject({ model: cloud, servedTier: 'balanced' });
    await db.assistantModelAccount.update({ where: { id: cloud }, data: { fastModel: null } });
    expect(first.routes.map(row => row.status)).toEqual(['Cloud', 'Cloud', 'Deterministic only']);
    expect(JSON.stringify(first)).not.toContain('test-secret-marker');
    expect((await scoped({ sourceLocale: 'pt-PT', targetLocale: 'en' })).routes[1]?.status).toBe('Stored wording');
    expect(first.scope).toEqual({ name: 'Example scope' });
    const profile = await db.assistantUnitPersonality.create({ data: { ownerBotId: owner, unitId: unit, mode: 'REVIEW' } });
    await db.runtimeSetting.create({ data: { ...conversationSetting(account, unit, bot),
      valueJson: newConversationLearning(unit, profile.id, now, false) } });
    const key = semanticHumourSetting(account, unit, bot);
    const policy = { enabledAt: now.toISOString(), config: { mode: 'hybrid', cloudAccountId: cloud, localAccountId: local } };
    await db.runtimeSetting.create({ data: { ...key, valueJson: policy } });
    expect((await scoped()).routes[2]?.accounts.map(a => a.id)).toEqual([cloud]);
    await db.assistantModelAccount.update({ where: { id: local }, data: { enabled: true } });
    const ready = await scoped();
    expect(ready.routes[1]?.accounts.map(a => a.id)).toEqual([local, cloud]);
    expect(ready.routes[2]?.accounts.map(a => a.id)).toEqual([local, cloud]);
    await db.assistantModelAccount.update({ where: { id: local }, data: { cooldownUntil: new Date(+now + 60_000) } });
    const cooling = await scoped();
    expect(cooling.routes[1]?.accounts.map(a => a.id)).toEqual([cloud, local]);
    expect(cooling.routes[2]?.accounts.map(a => a.id)).toEqual([cloud]);
    await db.runtimeSetting.update({ where: { whatsAppAccountId_key: key }, data: { valueJson: {
      ...policy, config: { ...policy.config, dailyEscalations: 0 } } } });
    const localOnly = (await scoped()).routes[2];
    expect(localOnly).toMatchObject({ status: 'Local', accounts: [{ id: local }] });
    expect(localOnly?.details).toEqual([{ label: 'Cloud processing', value: 'Off' }]);
    await db.runtimeSetting.update({ where: { whatsAppAccountId_key: key }, data: { valueJson: {
      ...policy, config: { mode: 'semantic', dailyRequests: 0 } } } });
    const exhausted = (await scoped()).routes[2];
    expect(exhausted?.status).toBe('Budget reached');
    expect(exhausted?.details).toContainEqual({ label: 'Cloud processing', value: 'Allowed within the unit limits' });
    expect(exhausted?.details).toContainEqual({ label: 'Unit cloud allowance', value: '2 left today · 20 left this month' });
    await db.assistantModelAccount.update({ where: { id: cloud }, data: { monthlyCallLimit: 0 } });
    expect((await scoped()).routes[1]?.accounts.map(a => a.id)).toEqual([local]);
    await db.botSetting.create({ data: { key: ASSISTANT_INSTALLATION_BUDGET_SETTING, valueJson: { monthlyCallLimit: 0, monthlyTokenLimit: null } } });
    ownsBudget = true;
    expect((await scoped()).routes.every(row => row.accounts.length === 0)).toBe(true);
    expect(await db.assistantModelUsage.count()).toBe(usage);
    expect(await db.pluginQuotaUsage.count()).toBe(quota);
  });
});
