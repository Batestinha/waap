import { PrismaClient } from '@prisma/client';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { AssistantAccountsService } from '../src/platform/operatorConsole/assistantAccountsService';
import type { AppConfig } from '../src/platform/config/runtimeConfig';

// Needs a migrated scratch database: ASSISTANT_ACCOUNTS_TEST_DATABASE_URL=postgresql://...
const url = process.env.ASSISTANT_ACCOUNTS_TEST_DATABASE_URL;
const config = { SECRET_ENCRYPTION_KEY: 'test-key-test-key-test-key-test-key-00' } as AppConfig;

describe.skipIf(!url)('AssistantAccountsService', () => {
  const db = new PrismaClient({ datasourceUrl: url ?? '' });
  const service = new AssistantAccountsService(db, config);
  const add = (label: string, extra: Record<string, unknown> = {}) =>
    service.create({ label, provider: 'openai', accessType: 'api', apiKey: `sk-${label}`, ...extra });

  beforeEach(async () => {
    await db.assistantModelAccount.deleteMany();
    await db.assistantModelUsage.deleteMany();
    await db.botSetting.deleteMany({ where: { key: 'assistant.budget.installation' } });
  });
  afterAll(async () => { await db.$disconnect(); });

  it('inventories confirmed models and preserves operator preferences and disabled tiers', async () => {
    const created = await add('catalog', { model: 'existing' });
    const discovery = new AssistantAccountsService(db, config, { catalog: async (_account, _config, options) => {
      const models = [{ id: 'gpt-6-luna', label: 'Fast' }, { id: 'unknown-new', label: 'New' }];
      options?.onConfirmed?.(models);
      return { source: 'provider', models };
    } });
    const stale = await db.assistantModelAccount.findUniqueOrThrow({ where: { id: created.id } });
    await discovery.update(created.id, { tierModels: { frontier: null } });
    await discovery.discoverTierModels(stale);
    await discovery.discoverTierModels(await db.assistantModelAccount.findUniqueOrThrow({ where: { id: created.id } }));
    const saved = (await discovery.list()).accounts[0]!;
    expect(saved.tierModels).toEqual({ fast: null, balanced: 'existing', frontier: null });
    expect(saved.disabledTiers).toEqual(['frontier']);
    expect(saved.inventory).toContainEqual(expect.objectContaining({ id: 'gpt-6-luna', profiles: expect.arrayContaining([expect.objectContaining({ tier: 'fast' })]) }));
    expect(saved.inventory).toContainEqual(expect.objectContaining({ id: 'unknown-new', profiles: [] }));
    await discovery.update(created.id, { tierModels: { fast: 'my-model', balanced: null } });
    await discovery.discoverTierModels(stale);
    expect((await discovery.list()).accounts[0]?.tierModels).toEqual({ fast: 'my-model', balanced: null, frontier: null });
  });

  it('keeps suggested client controls out of hard reasoning floors and skips unchanged inventory writes', async () => {
    const created = await service.create({ provider: 'anthropic', accessType: 'subscription', model: 'claude-test' });
    const discovery = new AssistantAccountsService(db, config, { catalog: async () => ({
      source: 'suggested', models: [{ id: 'claude-test', label: 'Claude', efforts: ['medium', 'high'] }]
    }) });
    await discovery.models(created.id);
    const before = await db.assistantModelAccount.findUniqueOrThrow({ where: { id: created.id } });
    await discovery.models(created.id);
    const after = await db.assistantModelAccount.findUniqueOrThrow({ where: { id: created.id } });
    expect(after.updatedAt).toEqual(before.updatedAt);
    expect((await discovery.list()).accounts[0]?.inventory[0]?.efforts).toEqual([]);
    await expect(discovery.assignTier(created.id, { model: 'claude-test', effort: 'high', tier: 'frontier' }))
      .rejects.toMatchObject({ statusCode: 422 });
  });

  it('classifies a previously unknown configuration through the capped benchmark exactly once', async () => {
    const created = await add('bench', { model: 'new-model' });
    const runId = crypto.randomUUID();
    await db.assistantModelAccount.update({ where: { id: created.id }, data: {
      modelInventory: { source: 'provider', models: [{ id: 'new-model', label: 'New' }] }
    } });
    const asks: unknown[] = [];
    const answers = [['Évora', 'Porto', 'Braga', 'Viseu'], ['Saturday', '19:15', 'North Hall', 'pending'], ['wrong']];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      asks.push(body);
      expect(body.model).toBe('new-model');
      expect(body.max_output_tokens).toBe(1024);
      expect(body.reasoning).toEqual({ effort: 'medium' });
      return Response.json({ output_text: JSON.stringify({ answers: answers[asks.length - 1] }), usage: { input_tokens: 10, output_tokens: 20 } });
    }));
    try {
      const request = { model: 'new-model', effort: 'medium', ceiling: 'frontier', maxCalls: 3, runId };
      await expect(service.benchmark(created.id, request)).resolves.toMatchObject({ tier: 'balanced', cases: [{ correct: true }, { correct: true }, { correct: false }] });
      await expect(service.benchmark(created.id, request)).rejects.toMatchObject({ statusCode: 409 });
      expect(asks).toHaveLength(3);
      const saved = (await service.list()).accounts[0]!;
      expect(saved.inventory[0]?.profiles).toEqual([{ tier: 'balanced', effort: 'medium', source: 'benchmark' }]);
      expect(saved.usage).toMatchObject({ calls: 3, inputTokens: 30, outputTokens: 60 });
      await expect(service.assignTier(created.id, { model: 'new-model', effort: 'high', tier: 'frontier' })).rejects.toMatchObject({ statusCode: 422 });
      await service.update(created.id, { apiKey: 'replacement' });
      expect((await service.list()).accounts[0]?.inventory).toEqual([]);
    } finally { vi.unstubAllGlobals(); await db.botSetting.deleteMany({ where: { key: 'ai.benchmark.' + runId } }); }
  });

  it('saves limits and context per account and an installation budget, and lists this month\'s usage', async () => {
    const created = await add('limited', { monthlyCallLimit: 100, contextTokens: 4096 });
    expect(created).toMatchObject({ monthlyCallLimit: 100, monthlyTokenLimit: null, contextTokens: 4096, effectiveContextTokens: 4096, locality: 'cloud' });
    expect(await service.update(created.id, { monthlyCallLimit: null, monthlyTokenLimit: 5000 })).toMatchObject({ monthlyCallLimit: null, monthlyTokenLimit: 5000 });
    await expect(service.update(created.id, { monthlyCallLimit: -1 })).rejects.toThrow();
    await expect(service.update(created.id, { contextTokens: 10 })).rejects.toThrow();
    const local = await service.create({ provider: 'ollama', accessType: 'api', apiKey: 'local', endpoint: 'http://wabp-ollama:11434/api/chat' });
    expect(local).toMatchObject({ locality: 'local', contextTokens: null, effectiveContextTokens: 2048 });

    const saved = await service.setBudget({ monthlyCallLimit: 1000, monthlyTokenLimit: null });
    expect(saved.budget.installation).toMatchObject({ monthlyCallLimit: 1000, monthlyTokenLimit: null, usage: { calls: 0 } });
    await expect(service.setBudget({ monthlyCallLimit: 'many' })).rejects.toThrow();
    expect(await db.auditLog.findFirst({ where: { action: 'operator_console.assistant_budget.updated' }, orderBy: { createdAt: 'desc' } }))
      .toMatchObject({ metadataJson: { monthlyCallLimit: 1000, monthlyTokenLimit: null } });

    const periodKey = new Date().toISOString().slice(0, 7);
    await db.assistantModelUsage.createMany({ data: [
      { subjectKind: 'account', subjectId: created.id, periodKey, calls: 3, inputTokens: 100, outputTokens: 20 },
      { subjectKind: 'installation', subjectId: '__installation__', periodKey, calls: 3, failedCalls: 1 },
      { subjectKind: 'plugin', subjectId: 'official.nl-assistant', periodKey, calls: 3 }
    ] });
    const { accounts, budget } = await service.list();
    expect(accounts.find((account) => account.id === created.id)?.usage).toEqual({ calls: 3, failedCalls: 0, inputTokens: 100, outputTokens: 20 });
    expect(accounts.find((account) => account.id === local.id)?.usage).toEqual({ calls: 0, failedCalls: 0, inputTokens: 0, outputTokens: 0 });
    expect(budget.periodKey).toBe(periodKey);
    expect(budget.installation.usage).toEqual({ calls: 3, failedCalls: 1, inputTokens: 0, outputTokens: 0 });
    expect(budget.features).toEqual([{ pluginId: 'official.nl-assistant', usage: { calls: 3, failedCalls: 0, inputTokens: 0, outputTokens: 0 } }]);
  });

  it('holds more accounts than any fixed list, in the order they were added', async () => {
    for (let index = 0; index < 25; index += 1) await add(`a${index}`);
    const { accounts } = await service.list();
    expect(accounts).toHaveLength(25);
    expect(accounts.map((account) => account.position)).toEqual([...Array(25).keys()]);
  });

  it('never returns or stores a key in clear text', async () => {
    const created = await add('secret');
    expect(JSON.stringify(created)).not.toContain('sk-secret');
    expect(created.credentialConfigured).toBe(true);
    expect(JSON.stringify(await service.list())).not.toContain('sk-secret');
    const row = await db.assistantModelAccount.findUniqueOrThrow({ where: { id: created.id } });
    expect(row.encryptedCredential).not.toContain('sk-secret');
    expect(JSON.stringify(await db.auditLog.findMany())).not.toContain('sk-secret');
  });

  it('reorders, and refuses a list that is stale', async () => {
    const [a, b, c] = [await add('a'), await add('b'), await add('c')];
    await service.reorder({ accountIds: [c.id, a.id, b.id] });
    expect((await service.list()).accounts.map((account) => account.label)).toEqual(['c', 'a', 'b']);
    await expect(service.reorder({ accountIds: [a.id, b.id] })).rejects.toMatchObject({ statusCode: 409 });
    await expect(service.reorder({ accountIds: [a.id, a.id, b.id] })).rejects.toMatchObject({ statusCode: 409 });
  });

  it('keeps concurrent adds and reorders consistent', async () => {
    const [a, b] = [await add('a'), await add('b')];
    await Promise.allSettled([add('c'), service.reorder({ accountIds: [b.id, a.id] }), add('d')]);
    const positions = (await service.list()).accounts.map((account) => account.position);
    expect(new Set(positions).size).toBe(positions.length);
  });

  it('activates, deactivates and removes, closing the gap and deleting the credential', async () => {
    const [a, b, c] = [await add('a'), await add('b'), await add('c')];
    expect((await service.update(b.id, { enabled: false })).enabled).toBe(false);
    expect((await service.update(b.id, { enabled: true })).enabled).toBe(true);
    await service.remove(b.id);
    expect(await db.assistantModelAccount.findUnique({ where: { id: b.id } })).toBeNull();
    expect((await service.list()).accounts.map((account) => [account.id, account.position])).toEqual([[a.id, 0], [c.id, 1]]);
    await expect(service.remove(b.id)).rejects.toMatchObject({ statusCode: 404 });
  });

  it('clears an old penalty when the key is replaced', async () => {
    const a = await add('a');
    await db.assistantModelAccount.update({ where: { id: a.id }, data: { health: 'needs_sign_in', lastErrorCode: 'http_401', consecutiveFailures: 3 } });
    expect(await service.update(a.id, { apiKey: 'sk-new' })).toMatchObject({ health: 'untested', lastErrorCode: null });
  });

  it('saves an account\'s effort, returns it to the scope, and refuses levels the provider lacks', async () => {
    const a = await add('a');
    await db.assistantModelAccount.update({ where: { id: a.id }, data: { health: 'error', lastErrorCode: 'http_400' } });
    expect(await service.update(a.id, { reasoningEffort: 'max' })).toMatchObject({ reasoningEffort: 'max', health: 'untested', lastErrorCode: null });
    expect(await service.update(a.id, { reasoningEffort: null })).toMatchObject({ reasoningEffort: null });
    await expect(service.update(a.id, { reasoningEffort: 'huge' })).rejects.toThrow();
    const claude = await add('c', { provider: 'anthropic' });
    await expect(service.update(claude.id, { reasoningEffort: 'minimal' })).rejects.toMatchObject({ statusCode: 400 });
    const gemini = await add('g', { provider: 'google' });
    expect(gemini.reasoningEfforts).toEqual([]);
    await expect(service.update(gemini.id, { reasoningEffort: 'low' })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('refuses something that is not a model name, such as an autofilled email', async () => {
    await expect(add('a', { model: 'someone@example.com' })).rejects.toThrow('not a model name');
    const a = await add('b');
    await expect(service.update(a.id, { model: 'someone@example.com' })).rejects.toThrow('not a model name');
    expect((await service.update(a.id, { model: 'openai/gpt-5.5:free' })).model).toBe('openai/gpt-5.5:free');
    expect((await add('c', { model: '' })).model).toBe('gpt-5.5');
  });

  it('generates a unique name when none is given, keeping names the operator chose', async () => {
    const key = { provider: 'anthropic', accessType: 'api', apiKey: 'sk-x' };
    expect((await service.create(key)).label).toBe('Anthropic API');
    expect((await service.create({ ...key, label: '  ' })).label).toBe('Anthropic API 2');
    expect((await service.create({ ...key, label: 'Mine' })).label).toBe('Mine');
    expect((await service.create({ provider: 'openai', accessType: 'subscription' })).label).toBe('OpenAI subscription');
  });

  it('renames a generated subscription account to its signed-in email, once, and never a chosen name', async () => {
    const signedIn = { status: 'succeeded', identity: { email: 'climber@example.com', planType: 'max' } };
    const fetchFn = (async () => new Response(JSON.stringify(signedIn))) as never;
    const signIn = new AssistantAccountsService(db, config, { runtime: { url: 'http://sidecar', token: 't', fetchFn } });
    const generated = await service.create({ provider: 'anthropic', accessType: 'subscription' });
    const second = await service.create({ provider: 'anthropic', accessType: 'subscription' });
    const chosen = await service.create({ provider: 'anthropic', accessType: 'subscription', label: 'Work' });
    for (const account of [generated, second, chosen]) await signIn.loginState(account.id);
    const labels = (await service.list()).accounts.map((account) => account.label);
    expect(labels).toEqual(['climber@example.com', 'climber@example.com', 'Work']);
    await service.update(generated.id, { label: 'Renamed' });
    await signIn.loginState(generated.id);
    expect((await service.list()).accounts[0]!.label).toBe('Renamed');
  });

  it('validates what each access type may hold', async () => {
    await expect(service.create({ label: 'x', provider: 'openai', accessType: 'api' })).rejects.toThrow();
    await expect(service.create({ label: 'x', provider: 'google', accessType: 'subscription' })).rejects.toThrow();
    await expect(service.create({ label: 'x', provider: 'openai', accessType: 'subscription', apiKey: 'k' })).rejects.toThrow();
    const subscription = await service.create({ label: 'sub', provider: 'anthropic', accessType: 'subscription' });
    expect(subscription).toMatchObject({ credentialConfigured: false, accessType: 'subscription' });
    await expect(service.update(subscription.id, { apiKey: 'k' })).rejects.toMatchObject({ statusCode: 400 });
  });

  it('records a test failure without exposing the provider body', async () => {
    const a = await add('a', { endpoint: 'http://127.0.0.1:9/none' });
    const result = await service.test(a.id);
    expect(result).toMatchObject({ answered: false, failureCode: 'network', account: { health: 'cooling_down' } });
  });
});
