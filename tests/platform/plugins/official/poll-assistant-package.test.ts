import { historicalListing } from '../../../../src/platform/pluginRuntime/manager/historicalListing';
import { historicalManifest } from '../../../fixtures/historicalHost';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { validatePluginManifest } from '../../../../src/platform/pluginRuntime/manifest';
import {
  assertRuntimeManifestMatchesPackage,
  pluginPackageManifestSchema
} from '../../../../src/platform/pluginRuntime/manager/pluginPackageManifest';
import { pluginRegistryIndexSchema } from '../../../../src/platform/pluginRuntime/manager/pluginRegistryIndex';
import {
  BUNDLED_OFFICIAL_PLUGINS,
  HISTORICAL_CATALOG_SOURCES,
  OFFICIAL_CATALOG_PLUGINS,
  OFFICIAL_PLUGINS
} from '../../../officialPluginsFixture';
import { pollAssistantPlugin } from '../../../../.cache/official-plugin-tests/poll-assistant/src';
import { pollAssistantMessages } from '../../../../.cache/official-plugin-tests/poll-assistant/src/messages';

const repoRoot = process.cwd();
const packageRoot = path.join(repoRoot, '.cache/official-plugin-tests/poll-assistant');

describe('official.poll-assistant package integration', () => {
  it('registers as an official catalog plugin without becoming bundled', () => {
    expect(HISTORICAL_CATALOG_SOURCES).toContain(pollAssistantPlugin);
    const catalogEntry = OFFICIAL_CATALOG_PLUGINS.find(plugin => plugin.manifest.pluginId === pollAssistantPlugin.manifest.pluginId);
    expect(catalogEntry?.manifest).toEqual(historicalManifest(pollAssistantPlugin.manifest));
    expect(OFFICIAL_PLUGINS).toContain(catalogEntry);
    expect(BUNDLED_OFFICIAL_PLUGINS).not.toContain(pollAssistantPlugin);
    expect(pollAssistantPlugin.registerCommands).toBeTypeOf('function');
    expect(pollAssistantPlugin.registerCancellations).toBeTypeOf('function');
    expect(pollAssistantPlugin.registerHooks).toBeTypeOf('function');
    expect(pollAssistantPlugin.registerAssistantTools).toBeTypeOf('function');
    expect(() => validatePluginManifest(historicalManifest(pollAssistantPlugin.manifest))).not.toThrow();
  });

  it('keeps package and registry lifecycle declarations in exact parity', () => {
    const packageManifest = pluginPackageManifestSchema.parse(historicalListing(readJson(
      path.join(packageRoot, 'wa-plugin.json')
    )));
    expect(() => assertRuntimeManifestMatchesPackage(
      historicalManifest(pollAssistantPlugin.manifest),
      packageManifest
    )).not.toThrow();
    expect(packageManifest.dataVersion).toBe('9');

    const registry = pluginRegistryIndexSchema.parse(readJson(
      path.join(repoRoot, '.cache/official-plugin-tests/index.json')
    ));
    const registryVersion = registry.plugins
      .find((plugin) => plugin.pluginId === packageManifest.pluginId)
      ?.versions.find((version) => version.version === packageManifest.version);

    expect(registryVersion?.dataVersion).toBe(packageManifest.dataVersion);
    expect(registryVersion?.commands).toEqual(packageManifest.commands);
    expect(registryVersion?.eventSubscriptions).toEqual(packageManifest.eventSubscriptions);
    expect(registryVersion?.requiredPermissions).toEqual(packageManifest.requiredPermissions);
    expect(registryVersion?.requiredBotCapabilities).toEqual(packageManifest.requiredBotCapabilities);
    expect(registryVersion?.dangerousActions).toEqual(packageManifest.dangerousActions);
    expect(registryVersion?.backgroundJobs).toEqual(packageManifest.backgroundJobs);
    expect(registryVersion?.backgroundJobAvailability).toBe(packageManifest.backgroundJobAvailability);
    expect(registryVersion?.cancellation).toEqual(packageManifest.cancellation);
    expect(registryVersion?.dependencies).toEqual(packageManifest.dependencies);
    expect(registryVersion?.databases).toEqual(packageManifest.databases);
    expect(registryVersion?.ownedData).toEqual(packageManifest.ownedData);
    expect(registryVersion?.help).toEqual(packageManifest.help);
    expect(registryVersion?.operatorConsole).toEqual(packageManifest.operatorConsole);
  });

  it('ships the exact source migration and a complete pt-PT namespace', () => {
    for (const migration of [
      '001_init.sql',
      '002_private_ballots.sql',
      '003_timing_and_announcements.sql',
      '004_source_survey_lifecycles.sql',
      '005_poll_outcomes.sql',
      '006_delivery_recipients_and_activation_suppression.sql',
      '007_template_mentions.sql',
      '008_message_lifecycle.sql'
    ]) {
      const sourceMigration = readFileSync(path.join(
        repoRoot,
        '.cache/official-plugin-tests/poll-assistant/migrations/polls',
        migration
      ), 'utf8');
      const packagedMigration = readFileSync(path.join(
        packageRoot,
        'migrations/polls',
        migration
      ), 'utf8');
      expect(packagedMigration).toBe(sourceMigration);
    }

    const translation = readJson(path.join(
      repoRoot,
      '.cache/official-plugin-tests/poll-assistant/locales/pt-PT/official.poll-assistant.json'
    )) as Record<string, string>;
    expect(Object.keys(pollAssistantMessages)).toEqual(expect.arrayContaining([
      'official.poll-assistant.failure.publication',
      'official.poll-assistant.failure.publicationUnconfirmed',
      'official.poll-assistant.result.summary',
      'official.poll-assistant.result.tally',
      'official.poll-assistant.result.quorumNotMet',
      'official.poll-assistant.result.selected',
      'official.poll-assistant.result.tie',
      'official.poll-assistant.result.noDecision',
      'official.poll-assistant.result.measuredDistribution',
      'official.poll-assistant.result.measuredScale',
      'official.poll-assistant.result.counted'
    ]));
    expect(Object.keys(translation).sort()).toEqual(Object.keys(pollAssistantMessages).sort());
    for (const [key, source] of Object.entries(pollAssistantMessages)) {
      expect(placeholders(translation[key] ?? ''), key).toEqual(placeholders(source));
    }
  });
});

function readJson(filePath: string): unknown {
  return JSON.parse(readFileSync(filePath, 'utf8')) as unknown;
}

function placeholders(value: string): string[] {
  return [...value.matchAll(/\{([A-Za-z0-9_]+)\}/g)]
    .map((match) => match[1] ?? '')
    .sort();
}
