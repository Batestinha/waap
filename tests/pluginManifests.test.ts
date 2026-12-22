import { HistoricalI18n, HistoricalRouter } from './fixtures/historicalHost';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { BUNDLED_PLUGINS, PLUGIN_MANIFESTS } from '../src/platform/pluginRuntime/registry';
import { validatePluginManifest, type PluginManifest } from '../src/platform/pluginRuntime/manifest';
import { I18nService } from '../src/platform/i18n';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { registerHelpCommand } from '../src/adminBot/router/help';
import { assertHelpCoverage } from '../src/adminBot/router/helpCoverage';
import { MemoryPluginEphemeralStore } from '../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import { HistoricalPluginDataStore, MemoryPluginDataStore } from './platform/plugins/official/testUtils';
import { assertAssistantCoverage } from '../src/platform/nlAssistant';
import { HISTORICAL_CATALOG_SOURCES, OFFICIAL_PLUGINS, OFFICIAL_PLUGIN_CONTROLS } from './officialPluginsFixture';

// Manifest discovery can register flows. Any attempt to start one or touch state fails the test.
function unexpectedExecution(): never { throw new Error('Flow execution during command discovery'); }
const registrationFlow = {
  register() {}, registerDefinitionResolver() {}, registerPromptHandler() {},
  workflowRuntimeBindingId: 'discovery',
  get workflowRuns(): never { return unexpectedExecution(); },
  ensureInitialPromptDelivered: unexpectedExecution, whenTransportReady: unexpectedExecution,
  recoverActiveStepPrompts: unexpectedExecution, enqueueWorkflowRun: unexpectedExecution,
  promptChoice: unexpectedExecution, cancelPromptBySubject: unexpectedExecution,
  getLockedPromptLock: unexpectedExecution, acknowledgePromptLock: unexpectedExecution,
  getPromptLockDecision: unexpectedExecution, recordPromptLockDecision: unexpectedExecution,
  inspectIdentityFlowStart: unexpectedExecution, startFlowForIdentity: unexpectedExecution,
  startPrivateContinuation: unexpectedExecution, getSessionSnapshot: unexpectedExecution, startFlow: unexpectedExecution
};

describe('plugin manifests', () => {
  it('declares valid installed plugin IDs and commands', () => {
    for (const manifest of PLUGIN_MANIFESTS) {
      expect(() => validatePluginManifest(manifest)).not.toThrow();
      expect(manifest.commands.length + (manifest.eventSubscriptions?.length ?? 0)).toBeGreaterThan(0);
    }
  });

  it('uses qualified plugin action names', () => {
    for (const manifest of PLUGIN_MANIFESTS) {
      for (const permission of manifest.requiredPermissions) {
        expect(
          /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/.test(permission),
          `${manifest.pluginId} references ${permission}`
        ).toBe(true);
      }
    }
  });

  it('validates compatibility and dependency declarations', () => {
    expect(() => validatePluginManifest(testManifest({
      coreApiRange: '>=0.1.0',
      dependencies: [
        { pluginId: 'vendor.other', versionRange: '^1.0.0' },
        { pluginId: 'vendor.optional', versionRange: '>=1.2.3', optional: true }
      ]
    }))).not.toThrow();

    expect(() => validatePluginManifest(testManifest({ coreApiRange: 'latest' })))
      .toThrow('Invalid coreApiRange');
    expect(() => validatePluginManifest(testManifest({ version: 'one' })))
      .toThrow('Invalid plugin version');
    expect(() => validatePluginManifest(testManifest({
      dependencies: [{ pluginId: 'Bad.Plugin', versionRange: '^1.0.0' }]
    }))).toThrow('Invalid dependency pluginId');
    expect(() => validatePluginManifest(testManifest({
      dependencies: [{ pluginId: 'vendor.other', versionRange: 'next' }]
    }))).toThrow('Invalid dependency range');
  });

  it('requires installed-available background jobs to be declared and subscribed', () => {
    expect(() => validatePluginManifest(testManifest({
      eventSubscriptions: ['plugin.job'],
      backgroundJobs: ['durable.work'],
      backgroundJobAvailability: 'installed'
    }))).not.toThrow();
    expect(() => validatePluginManifest(testManifest({
      eventSubscriptions: ['plugin.job'],
      backgroundJobs: [],
      backgroundJobAvailability: 'installed'
    }))).toThrow(/without declaring jobs/i);
    expect(() => validatePluginManifest(testManifest({
      eventSubscriptions: [],
      backgroundJobs: ['durable.work'],
      backgroundJobAvailability: 'installed'
    }))).toThrow(/without subscribing to plugin.job/i);
  });

  it('validates declared plugin-owned data resources', () => {
    expect(() => validatePluginManifest(testManifest({
      ownedData: [{ resource: 'transport.poll-history' }]
    }))).not.toThrow();
    expect(() => validatePluginManifest(testManifest({
      ownedData: [
        { resource: 'transport.poll-history' },
        { resource: 'transport.poll-history' }
      ]
    }))).toThrow(/duplicate owned data resource/i);
  });

  it('requires key-backed assistant metadata to exist in the plugin catalog', () => {
    expect(() => validatePluginManifest(testManifest({
      assistant: {
        summary: 'Fallback summary',
        summaryKey: 'vendor.test.missing'
      }
    }))).toThrow(/assistant summary references missing message/i);
  });

  it('keeps plugin manifests, registered commands, and help metadata in sync', () => {
    const router = new CommandRouter();
    const i18n = new I18nService();

    registerHelpCommand(router);
    for (const plugin of BUNDLED_PLUGINS) {
      plugin.registerCommands?.({
        router,
        config: {} as never,
        flowEngine: {
          register: () => undefined,
          registerPromptHandler: () => undefined,
          registerDefinitionResolver: () => undefined
        } as never,
        queue: {} as never,
        i18n,
        pluginId: plugin.manifest.pluginId,
        manifest: plugin.manifest,
        dataStore: new MemoryPluginDataStore(),
        ephemeralStore: new MemoryPluginEphemeralStore(plugin.manifest.pluginId),
        configFor: async () => ({}),
        enabledFor: async () => true,
        setConfig: async () => undefined,
        enqueuePluginJob: async () => undefined
      });
    }

    expect(() => assertHelpCoverage(router.listCommands(), PLUGIN_MANIFESTS)).not.toThrow();
    expect(() => assertAssistantCoverage({
      commands: router.listCommands(),
      manifests: PLUGIN_MANIFESTS,
      controls: OFFICIAL_PLUGIN_CONTROLS,
      requirePluginMetadata: true,
      requirePluginCommandMetadata: true,
      requireConfigControls: true
    })).not.toThrow();
  });

  it('keeps all official plugin manifests covered by assistant metadata and config controls', () => {
    expect(() => assertAssistantCoverage({
      commands: [],
      manifests: OFFICIAL_PLUGINS.map((plugin) => plugin.manifest),
      controls: OFFICIAL_PLUGIN_CONTROLS,
      requirePluginMetadata: true,
      requireConfigControls: true
    })).not.toThrow();
  });

  it('gives every official command a localized feature, topic, and example', () => {
    const router = new HistoricalRouter();
    const i18n = new I18nService();
    for (const plugin of OFFICIAL_PLUGINS) {
      plugin.registerCommands?.({
        router,
        config: {} as never,
        flowEngine: {
          register: () => undefined,
          registerPromptHandler: () => undefined,
          registerDefinitionResolver: () => undefined
        } as never,
        queue: {} as never,
        i18n,
        pluginId: plugin.manifest.pluginId,
        manifest: plugin.manifest,
        dataStore: new MemoryPluginDataStore(),
        ephemeralStore: new MemoryPluginEphemeralStore(plugin.manifest.pluginId),
        configFor: async () => ({}),
        enabledFor: async () => true,
        setConfig: async () => undefined,
        enqueuePluginJob: async () => undefined
      });
    }

    const historicalI18n = new HistoricalI18n();
    for (const source of HISTORICAL_CATALOG_SOURCES) {
      if (!('registerCommands' in source)) continue;
      source.registerCommands?.({
        router: router.forPlugin,
        config: {
          PIWIGO_GALLERY_DEFAULT_BASE_URL: 'https://gallery.example', TOPOMARE_OIDC_ISSUER: 'https://issuer.example',
          TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID: 'test', TOPOMARE_WABP_PROVIDER_NAMESPACE: 'host',
          TOPOMARE_PIWIGO_PROVIDER_NAMESPACE: 'gallery', topomareWabpGalleryServiceOidcClientSecret: 'fixture'
        },
        flowEngine: registrationFlow,
        i18n: historicalI18n,
        pluginId: source.manifest.pluginId,
        manifest: source.manifest,
        dataStore: new HistoricalPluginDataStore(),
        ephemeralStore: new MemoryPluginEphemeralStore(source.manifest.pluginId),
        configFor: async () => ({}),
        enabledFor: async () => true,
        setConfig: async () => undefined,
        enqueuePluginJob: async () => undefined
      });
    }

    const manifests = OFFICIAL_PLUGINS.map((plugin) => plugin.manifest);
    expect(() => assertHelpCoverage(router.listCommands(), manifests)).not.toThrow();
    for (const command of router.listCommands()) {
      const manifest = manifests.find((candidate) => candidate.pluginId === command.metadata.pluginId)!;
      const help = command.metadata.help!;
      expect(help.featureId, `${command.namespace}/${command.subcommand} feature`).toBe(manifest.help?.featureId);
      expect(help.topicId, `${command.namespace}/${command.subcommand} topic`).toBeTruthy();
      expect(help.exampleKeys?.length, `${command.namespace}/${command.subcommand} examples`).toBeGreaterThan(0);
      for (const key of help.exampleKeys ?? []) {
        expect(manifest.defaultMessages[key], `${command.namespace}/${command.subcommand} ${key}`).toBeTruthy();
      }
    }
  });
});

function testManifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    pluginId: 'vendor.plugin',
    kind: 'managed_group',
    version: '1.2.3',
    coreApiRange: '>=0.1.0',
    messageNamespace: 'vendor.plugin',
    descriptionKey: 'vendor.plugin.description',
    defaultMessages: {
      'vendor.plugin.description': 'Test plugin.'
    },
    commands: ['/vendor run'],
    requiredPermissions: [],
    requiredBotCapabilities: [],
    configSchema: z.object({}).strict(),
    dangerousActions: [],
    backgroundJobs: [],
    cancellation: { workflows: [] },
    ...overrides
  };
}
