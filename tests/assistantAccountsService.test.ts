import { PrismaClient } from '@prisma/client';
import { afterAll, beforeEach, describe, expect, it } from 'vitest';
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

  beforeEach(async () => { await db.assistantModelAccount.deleteMany(); });
  afterAll(async () => { await db.$disconnect(); });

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
