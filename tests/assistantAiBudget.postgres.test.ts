import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'vitest';
import {
  ASSISTANT_INSTALLATION_BUDGET_SETTING,
  ASSISTANT_INSTALLATION_SUBJECT,
  PrismaAssistantBudgetStore,
  resolveAssistantScopeLocality
} from '../src/platform/nlAssistant';
import { ScopeManager } from '../src/platform/governance/scopes/scopeManager';

const url = process.env.WABP_ARCHIVE_POSTGRES_TEST_DATABASE_URL;
const database = url ? describe : describe.skip;
// A month no real run uses, so the global installation row belongs to this file.
const now = new Date('2099-03-15T10:00:00.000Z');
const periodKey = '2099-03';
const none = { monthlyCallLimit: null, monthlyTokenLimit: null };

database('assistant budgets with PostgreSQL', () => {
  let db: PrismaClient;
  let store: PrismaAssistantBudgetStore;
  const accounts: string[] = [];
  beforeAll(() => {
    db = new PrismaClient({ datasourceUrl: url! });
    store = new PrismaAssistantBudgetStore(db);
  });
  beforeEach(async () => {
    await db.assistantModelUsage.deleteMany({ where: { periodKey } });
    await db.botSetting.deleteMany({ where: { key: ASSISTANT_INSTALLATION_BUDGET_SETTING } });
  });
  afterAll(async () => {
    await db.assistantModelUsage.deleteMany({ where: { periodKey } });
    await db.botSetting.deleteMany({ where: { key: ASSISTANT_INSTALLATION_BUDGET_SETTING } });
    for (const id of accounts) await db.whatsAppAccount.delete({ where: { id } });
    await db.$disconnect();
  });

  const row = (subjectKind: string, subjectId: string) =>
    db.assistantModelUsage.findUnique({ where: { subjectKind_subjectId_periodKey: { subjectKind, subjectId, periodKey } } });

  it('counts a call for the installation, the account and the feature, then adds its tokens', async () => {
    const account = { id: `acct-${randomUUID()}`, ...none };
    await expect(store.reserveCall({ account, pluginId: 'official.nl-assistant', now })).resolves.toEqual({ kind: 'reserved' });
    await store.recordCall({ accountId: account.id, pluginId: 'official.nl-assistant', now, failed: false, inputTokens: 1200, outputTokens: 80 });
    await store.reserveCall({ account, pluginId: 'official.nl-assistant', now });
    await store.recordCall({ accountId: account.id, pluginId: 'official.nl-assistant', now, failed: true, inputTokens: 0, outputTokens: 0 });
    for (const [kind, id] of [['installation', ASSISTANT_INSTALLATION_SUBJECT], ['account', account.id], ['plugin', 'official.nl-assistant']] as const) {
      expect(await row(kind, id)).toMatchObject({ calls: 2, failedCalls: 1, inputTokens: 1200, outputTokens: 80 });
    }
    const snapshot = await store.snapshot(now);
    expect(snapshot.periodKey).toBe(periodKey);
    expect(snapshot.resetsAt.toISOString()).toBe('2099-04-01T00:00:00.000Z');
    expect(snapshot.installation).toEqual({ limits: none, usage: { calls: 2, failedCalls: 1, inputTokens: 1200, outputTokens: 80 } });
    expect(snapshot.accounts.get(account.id)?.calls).toBe(2);
  });

  it('blocks an account at its call limit without counting the refused call anywhere', async () => {
    const limited = { id: `acct-${randomUUID()}`, monthlyCallLimit: 2, monthlyTokenLimit: null };
    expect((await store.reserveCall({ account: limited, pluginId: 'p', now })).kind).toBe('reserved');
    expect((await store.reserveCall({ account: limited, pluginId: 'p', now })).kind).toBe('reserved');
    await expect(store.reserveCall({ account: limited, pluginId: 'p', now })).resolves.toEqual({ kind: 'blocked', subject: 'account' });
    expect((await row('installation', ASSISTANT_INSTALLATION_SUBJECT))?.calls).toBe(2);
    expect((await row('plugin', 'p'))?.calls).toBe(2);
    const other = { id: `acct-${randomUUID()}`, ...none };
    expect((await store.reserveCall({ account: other, pluginId: 'p', now })).kind).toBe('reserved');
  });

  it('blocks the installation once its tokens reach the limit, and a zero limit blocks at once', async () => {
    await db.botSetting.create({ data: { key: ASSISTANT_INSTALLATION_BUDGET_SETTING, valueJson: { monthlyCallLimit: null, monthlyTokenLimit: 1000 } } });
    const account = { id: `acct-${randomUUID()}`, ...none };
    expect((await store.reserveCall({ account, pluginId: 'p', now })).kind).toBe('reserved');
    await store.recordCall({ accountId: account.id, pluginId: 'p', now, failed: false, inputTokens: 900, outputTokens: 100 });
    await expect(store.reserveCall({ account, pluginId: 'p', now })).resolves.toEqual({ kind: 'blocked', subject: 'installation' });

    const zero = { id: `acct-${randomUUID()}`, monthlyCallLimit: 0, monthlyTokenLimit: null };
    await db.botSetting.deleteMany({ where: { key: ASSISTANT_INSTALLATION_BUDGET_SETTING } });
    await expect(store.reserveCall({ account: zero, pluginId: 'p', now })).resolves.toEqual({ kind: 'blocked', subject: 'account' });
    expect(await row('account', zero.id)).toBeNull();
  });

  it('never lets concurrent calls pass a limit', async () => {
    const account = { id: `acct-${randomUUID()}`, monthlyCallLimit: 5, monthlyTokenLimit: null };
    const results = await Promise.all(Array.from({ length: 20 }, () => store.reserveCall({ account, pluginId: 'p', now })));
    expect(results.filter((result) => result.kind === 'reserved')).toHaveLength(5);
    expect((await row('account', account.id))?.calls).toBe(5);
  });

  it('ignores a malformed installation setting instead of blocking every call', async () => {
    await db.botSetting.create({ data: { key: ASSISTANT_INSTALLATION_BUDGET_SETTING, valueJson: { monthlyCallLimit: 'lots' } } });
    expect((await store.snapshot(now)).installation.limits).toEqual(none);
  });

  it('keeps a scope local when it or any ancestor says so, and the scope manager sets and clears the rule', async () => {
    const id = `ai-locality-${randomUUID()}`; accounts.push(id);
    await db.whatsAppAccount.create({ data: { id, sessions: { create: { id, localAuthPath: `/unused/${id}` } } } });
    const parent = await db.botProfile.create({ data: { whatsAppAccountId: id, kind: 'GROUP_BUNDLE', memberCollection: true, name: 'Community' } });
    const child = await db.botProfile.create({ data: { whatsAppAccountId: id, kind: 'SINGLE_GROUP', name: 'Group', parentScopeId: parent.id } });
    const manager = new ScopeManager(db, id);
    await expect(resolveAssistantScopeLocality(db, child.id)).resolves.toBe('any');
    await expect(manager.setAiLocality(parent.id, 'local-only')).resolves.toEqual({ aiLocality: 'local-only', effectiveAiLocality: 'local-only' });
    await expect(resolveAssistantScopeLocality(db, child.id)).resolves.toBe('local-only');
    expect((await manager.getScope(child.id))).toMatchObject({ aiLocality: 'any', effectiveAiLocality: 'local-only' });
    await expect(manager.setAiLocality(parent.id, 'any')).resolves.toEqual({ aiLocality: 'any', effectiveAiLocality: 'any' });
    expect(await db.assistantProfileAiPolicy.findUnique({ where: { botProfileId: parent.id } })).toBeNull();
    await expect(new ScopeManager(db, 'another-account').setAiLocality(parent.id, 'local-only')).resolves.toBeNull();
    await expect(resolveAssistantScopeLocality(db, undefined)).resolves.toBe('any');
  });
});
