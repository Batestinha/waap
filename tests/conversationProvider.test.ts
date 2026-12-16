import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import type { AppConfig } from '../src/platform/config/runtimeConfig';
import { BUNDLED_PLUGIN_SOURCES } from '../src/platform/pluginRuntime/registry';
import type { LoadedPluginRecord } from '../src/platform/pluginRuntime/manager/pluginRuntimeLoader';
import { PluginRuntimeLoader } from '../src/platform/pluginRuntime/manager/pluginRuntimeLoader';
import { bindConversationProvider, conversationOwner } from '../src/platform/pluginRuntime/runtime/conversationProvider';
import { conversationContract } from '../packages/plugin-sdk/src/conversation';
import { workflowCallerContract } from '../src/platform/pluginRuntime/hostContracts';

function candidate(id = 'fixture.conversation'): LoadedPluginRecord {
  return { plugin: { manifest: { pluginId: id, hostContracts: [
    { contract: conversationContract }, { contract: workflowCallerContract('assistant') }
  ] } }, verifiedConversation: true, verifiedDigest: 'a'.repeat(64), packageDir: '/fixture' } as LoadedPluginRecord;
}

describe('installable conversation providers', () => {
  it('does not recreate a removed installation on startup', async () => {
    const db = { pluginInstallation: { findMany: vi.fn().mockResolvedValue([]) } } as unknown as PrismaClient;
    const runtime = await new PluginRuntimeLoader({ db, bundledPlugins: BUNDLED_PLUGIN_SOURCES,
      policy: { allowLocalDev: false, allowUnverifiedLoad: false } }).loadPlugins();
    expect(runtime.plugins).toEqual([]);
    expect(bindConversationProvider(runtime, db, {} as AppConfig)).toBeUndefined();
  });

  it('requires both contracts and an unambiguous immutable verified installation, regardless of ID', () => {
    const record = candidate();
    expect(conversationOwner([record])).toBe(record);
    expect(conversationOwner([record, candidate('other.plugin')])).toBeUndefined();
    const impersonator = candidate('official.nl-assistant');
    expect(conversationOwner([{ ...impersonator, verifiedConversation: false }])).toBeUndefined();
    expect(conversationOwner([{ ...impersonator, verifiedDigest: undefined }])).toBeUndefined();
    impersonator.plugin.manifest.hostContracts!.pop();
    expect(conversationOwner([impersonator])).toBeUndefined();
  });

  it('keeps host configuration out of the conversation callbacks', () => {
    const record = candidate();
    const registerHooks = vi.fn();
    const registerCommands = vi.fn();
    const bindConversation = vi.fn(() => ({ default: { registerHooks, registerCommands } }));
    Object.assign(record.plugin, { bindConversation });
    const runtime = { pluginRecords: [record], plugins: [record.plugin], skipped: [] };
    const config = { RUNTIME_BINDING_ID:'r', WHATSAPP_ACCOUNT_ID:'a', SECRET_ENCRYPTION_KEY:'never-share' } as AppConfig;
    const provider = bindConversationProvider(runtime, {} as PrismaClient, config)!;
    provider.plugin.registerHooks!({ config } as Parameters<NonNullable<typeof record.plugin.registerHooks>>[0]);
    provider.plugin.registerCommands!({ config } as Parameters<NonNullable<typeof record.plugin.registerCommands>>[0]);
    for (const fn of [registerHooks, registerCommands]) {
      expect(fn.mock.calls[0]![0].config).toEqual({ RUNTIME_BINDING_ID: 'r' });
    }
  });
});

it.runIf(process.env.WAAP_CONVERSATION_FIXTURE)('loads the candidate archive and the scoped personality panel from its metadata', async () => {
  const { readFileSync } = await import('node:fs');
  const prepared = JSON.parse(readFileSync(process.env.WAAP_CONVERSATION_FIXTURE!, 'utf8'));
  const { pluginId, version } = prepared.packageManifest;
  const installed = { pluginId, version, status: 'INSTALLED' as const, installedPath: prepared.packageDir,
    packageManifestJson: prepared.packageManifest, trustLevel: prepared.trustLevel, sourceKind: prepared.sourceKind,
    checksumSha256: prepared.checksumSha256 };
  const db = { pluginInstallation: { findMany: async () => [installed] } } as unknown as PrismaClient;
  const runtime = await new PluginRuntimeLoader({ db, policy: { allowLocalDev: false, allowUnverifiedLoad: false } }).loadPlugins();
  expect(runtime.skipped).toEqual([]);
  const provider = bindConversationProvider(runtime, db, { WHATSAPP_ACCOUNT_ID: 'a', RUNTIME_BINDING_ID: 'r' } as AppConfig);
  expect(provider?.manifest.pluginId).toBe('official.nl-assistant');
  expect(provider?.personalAssistant().manifest.execution?.environments).toEqual(['private', 'self']);
  const { OperatorConsolePluginPageService } = await import('../src/platform/operatorConsole/pluginPageService');
  const modules = await new OperatorConsolePluginPageService(db).moduleManifests();
  const page = modules.flatMap(module => module.pages).find(row => row.path === '/bot/plugins/official.nl-assistant/settings');
  expect(page?.rendererOptions?.settingsSections).toContainEqual({ id: 'personality', title: 'Personality', controlIds: [
    'plugin.official.nl-assistant.personality',
    ...['tone', 'warmth', 'enthusiasm', 'emoji', 'visuals', 'headings', 'lists'].map(field => 'plugin.official.nl-assistant.replyStyle.' + field)
  ] });
}, 30_000);
