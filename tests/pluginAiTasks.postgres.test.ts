import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';
import { afterAll, describe, expect, it, vi } from 'vitest';
import type { PluginManifest } from '../packages/plugin-sdk/src/manifest';
import type { AppConfig } from '../src/platform/config/runtimeConfig';
import { withUnitClockContext } from '../src/platform/governance/scopes/unitClockContext';
import type { I18nService } from '../src/platform/i18n/i18nService';
import { pluginAi } from '../src/platform/pluginRuntime/runtime/pluginAi';
import { AssistantAccountsService } from '../src/platform/operatorConsole/assistantAccountsService';
import { aiRoutingPreview } from '../src/platform/operatorConsole/aiRoutingPreview';

const url = process.env.WABP_AI_TASKS_TEST_DATABASE_URL;
describe.skipIf(!url)('SDK dispatch and Settings preview against the same account', () => {
  const db = new PrismaClient({ datasourceUrl: url ?? 'postgresql://unused@localhost:1/test' });
  const accountId = randomUUID(), unitId = randomUUID(), profileId = randomUUID(), botId = randomUUID(), pluginId = 'example.notes';
  const config = { WHATSAPP_ACCOUNT_ID: accountId, SECRET_ENCRYPTION_KEY: 'test-key-test-key-test-key-test-key-00' } as AppConfig;
  const manifest = { pluginId, aiTasks: [
    { id: 'summarize', descriptionKey: 'example.notes.summary', operation: 'text', requirement: 'optional', tier: 'fast' },
    { id: 'extract', descriptionKey: 'example.notes.extract', operation: 'structured', requirement: 'required', tier: 'frontier' },
    { id: 'strict-high', descriptionKey: pluginId + '.strict', operation: 'text', requirement: 'required', tier: 'balanced', reasoning: { minimum: 'high' } }
  ] } as PluginManifest;
  const manager = { isEnabled: async (id: string, scope: string) => id === pluginId && scope === unitId };
  const ai = pluginAi(manifest, {} as I18nService, config, manager, db);
  let providerAccount: string | undefined, installation: string | undefined;
  afterAll(async () => {
    vi.unstubAllGlobals();
    if (installation) await db.pluginInstallation.deleteMany({ where: { id: installation } });
    if (providerAccount) await db.assistantModelAccount.deleteMany({ where: { id: providerAccount } });
    await db.unitAuthority.deleteMany({ where: { unitId } });
    await db.unitProfile.deleteMany({ where: { unitId } });
    await db.unit.deleteMany({ where: { id: unitId } });
    await db.botProfile.deleteMany({ where: { id: profileId } });
    await db.bot.deleteMany({ where: { id: botId } });
    await db.whatsAppAccount.deleteMany({ where: { id: accountId } });
    await db.$disconnect();
  });

  it('previews promotion, atomically reserves a shared budget, and records the actual model', async () => {
    const calls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init: RequestInit) => {
      const body = JSON.parse(String(init.body));
      calls.push(body.model);
      if (body.model === 'busy-fast') return Response.json({ error: { message: 'Model is busy' } }, { status: 429, headers: { 'Retry-After': '60' } });
      return Response.json({ output_text: JSON.stringify(body.model === 'deep' ? { count: 3 } : { text: 'summary' }),
        usage: { input_tokens: 10, output_tokens: 2 } });
    }));
    await db.whatsAppAccount.create({ data: { id: accountId,
      sessions: { create: { id: accountId, localAuthPath: '/unused/' + accountId } } } });
    await db.runtimeBinding.create({ data: { id: accountId, whatsAppAccountId: accountId, whatsAppSessionId: accountId } });
    await db.bot.create({ data: { id: botId, name: 'SDK bot', whatsAppAccountId: accountId } });
    await db.unit.create({ data: { id: unitId, name: 'SDK unit', kind: 'SERVICE' } });
    await db.botProfile.create({ data: { id: profileId, name: 'SDK profile', kind: 'GROUP_BUNDLE' } });
    await db.unitProfile.create({ data: { unitId, profileId } });
    await db.unitAuthority.create({ data: { unitId, defaultProfileId: profileId, soloBotId: botId } });
    const installed = await db.pluginInstallation.create({ data: { pluginId, version: '1.0.0', sourceKind: 'ARCHIVE', trustLevel: 'OFFICIAL',
      manifestJson: { aiTasks: manifest.aiTasks! }, packageManifestJson: {}, compatibilityJson: {}, dependencyJson: {} } });
    installation = installed.id;
    const accounts = new AssistantAccountsService(db, config);
    const account = await accounts.create({ provider: 'openai', accessType: 'api', model: 'general', apiKey: 'fixture', monthlyCallLimit: 1 });
    providerAccount = account.id;
    await accounts.update(account.id, { tierModels: { fast: null, frontier: 'deep' } });
    const preview = await aiRoutingPreview(db, {});
    expect(preview.routes.find(row => row.declaration?.id === 'summarize')?.accounts[0]).toMatchObject({ model: 'general', servedTier: 'balanced' });
    expect(await ai.run('summarize', { prompt: 'x' })).toMatchObject({ reason: 'unit' });
    const run = (id: string, input: Parameters<typeof ai.run>[1]) => withUnitClockContext({ unitId }, () => ai.run(id, input));
    expect(await run('unknown', { prompt: 'x' })).toMatchObject({ reason: 'undeclared' });
    expect(await run('summarize', { prompt: 'x', signal: AbortSignal.abort() })).toMatchObject({ reason: 'cancelled' });
    expect(await run('strict-high', { prompt: 'summary' })).toMatchObject({ kind: 'unavailable', reason: 'no-route' });
    expect(calls).toEqual([]);
    const pair = await Promise.all([run('summarize', { prompt: 'summary' }), run('summarize', { prompt: 'summary' })]);
    expect(pair.map(result => result.kind).sort(), JSON.stringify(pair)).toEqual(['text', 'unavailable']);
    expect(calls).toEqual(['general']);
    expect((await accounts.list()).budget.tasks.find(row => row.accountId === account.id)).toMatchObject({ taskId: 'summarize', requested: 'fast', served: 'balanced', model: 'general', effort: 'default', usage: { calls: 1 } });
    await accounts.update(account.id, { monthlyCallLimit: null });
    expect(await run('extract', { prompt: 'count', schema: { type: 'object', properties: { count: { type: 'number' } }, required: ['count'] } }))
      .toEqual({ kind: 'structured', value: { count: 3 } });
    await accounts.update(account.id, { tierModels: { fast: 'busy-fast' } });
    expect(await run('summarize', { prompt: 'fallback' })).toMatchObject({ kind: 'text' });
    expect(await run('summarize', { prompt: 'ready sibling' })).toMatchObject({ kind: 'text' });
    expect(calls).toEqual(['general', 'deep', 'busy-fast', 'general', 'general']);
  });
});
