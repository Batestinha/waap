import { readdirSync, readFileSync, statSync } from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  BUNDLED_PLUGINS,
  DEFAULT_PLUGINS,
  PLUGIN_MANIFESTS,
  getPluginManifest
} from '../../../../src/platform/pluginRuntime/registry';
import { BUNDLED_OFFICIAL_PLUGINS, OFFICIAL_PLUGINS as BUNDLED_SOURCE_PLUGINS } from '../../../../src/plugins/official';
import { OFFICIAL_PLUGINS } from '../../../officialPluginsFixture';
import { DANGEROUS_PLUGIN_ACTION_TYPES } from '../../../../src/platform/pluginRuntime/runtime/pluginActionTypes';
import { validatePluginManifest } from '../../../../src/platform/pluginRuntime/manifest';
import { PluginRuntimeLoader } from '../../../../src/platform/pluginRuntime/manager/pluginRuntimeLoader';
import { BUNDLED_PLUGIN_SOURCES } from '../../../../src/platform/pluginRuntime/registry';
import {
  defineOfficialPlugins,
  validateOfficialPluginLanguageCatalog
} from '../../../../src/plugins/official/languageCatalog';

const officialPluginIds = [
  'official.address-book-sync',
  'official.send-group-history',
  'official.community-permanent-member-tag',
  'official.community-subgroups',
  'official.doas',
  'official.community-events',
  'official.geocoder',
  'official.piwigo-gallery',
  'official.poll-assistant',
  'official.nl-assistant',
  'official.weather',
  'official.workspace-connector'
];

const bundledOfficialPluginIds = [
  'official.doas',
  'official.nl-assistant'
];

describe('official plugin registry', () => {
  it('validates all official manifests and keeps bundled official plugins discoverable', () => {
    expect(DEFAULT_PLUGINS).toEqual([]);
    expect(OFFICIAL_PLUGINS.map((plugin) => plugin.manifest.pluginId).sort()).toEqual([...officialPluginIds].sort());
    expect(BUNDLED_SOURCE_PLUGINS.map(plugin => plugin.manifest.pluginId)).toEqual(bundledOfficialPluginIds);
    expect(BUNDLED_OFFICIAL_PLUGINS.map((plugin) => plugin.manifest.pluginId)).toEqual(bundledOfficialPluginIds);
    expect(BUNDLED_PLUGINS.map((plugin) => plugin.manifest.pluginId)).toEqual(bundledOfficialPluginIds);
    expect(PLUGIN_MANIFESTS.map((manifest) => manifest.pluginId)).toEqual(bundledOfficialPluginIds);

    for (const pluginId of officialPluginIds) {
      const manifest = OFFICIAL_PLUGINS.find((plugin) => plugin.manifest.pluginId === pluginId)?.manifest;
      expect(manifest?.pluginId).toBe(pluginId);
      expect(() => validatePluginManifest(manifest!)).not.toThrow();
    }
    for (const pluginId of bundledOfficialPluginIds) {
      expect(getPluginManifest(pluginId)?.pluginId).toBe(pluginId);
    }
    for (const pluginId of officialPluginIds.filter((pluginId) => !bundledOfficialPluginIds.includes(pluginId))) {
      expect(getPluginManifest(pluginId)).toBeUndefined();
    }
  });

  it('declares only known dangerous action types', () => {
    const dangerous = new Set<string>(DANGEROUS_PLUGIN_ACTION_TYPES);

    for (const manifest of OFFICIAL_PLUGINS.map((plugin) => plugin.manifest)) {
      for (const action of manifest.dangerousActions) {
        expect(dangerous.has(action), `${manifest.pluginId} declares ${action}`).toBe(true);
      }
    }
    expect(getPluginManifest('official.nl-assistant')?.dangerousActions).toEqual([]);
  });

  it('publishes a localized hierarchical help catalog for every official feature', () => {
    for (const manifest of OFFICIAL_PLUGINS.map((plugin) => plugin.manifest)) {
      const help = manifest.help;
      expect(help, `${manifest.pluginId} help`).toBeDefined();
      expect(manifest.defaultMessages[help!.titleKey], `${manifest.pluginId} feature title`).toBeTruthy();
      expect(manifest.defaultMessages[help!.summaryKey], `${manifest.pluginId} feature summary`).toBeTruthy();

      const topicIds = (help!.topics ?? []).map((topic) => topic.topicId);
      expect(topicIds.length, `${manifest.pluginId} topics`).toBeGreaterThan(0);
      expect(new Set(topicIds).size, `${manifest.pluginId} duplicate topics`).toBe(topicIds.length);
      for (const topic of help!.topics ?? []) {
        expect(manifest.defaultMessages[topic.titleKey], `${manifest.pluginId}/${topic.topicId} title`).toBeTruthy();
        expect(manifest.defaultMessages[topic.summaryKey], `${manifest.pluginId}/${topic.topicId} summary`).toBeTruthy();
        for (const command of topic.commands ?? []) {
          expect(manifest.commands, `${manifest.pluginId}/${topic.topicId} ${command}`).toContain(command);
        }
        for (const key of [...(topic.instructionKeys ?? []), ...(topic.exampleKeys ?? [])]) {
          expect(manifest.defaultMessages[key], `${manifest.pluginId}/${topic.topicId} ${key}`).toBeTruthy();
        }
        for (const instruction of topic.configBooleanInstructions ?? []) {
          expect(manifest.defaultMessages[instruction.trueKey], `${manifest.pluginId}/${topic.topicId} ${instruction.trueKey}`).toBeTruthy();
          expect(manifest.defaultMessages[instruction.falseKey], `${manifest.pluginId}/${topic.topicId} ${instruction.falseKey}`).toBeTruthy();
        }
      }
    }

    const assistant = OFFICIAL_PLUGINS.find((plugin) => plugin.manifest.pluginId === 'official.nl-assistant')!.manifest;
    expect(assistant.help?.topics?.map((topic) => topic.topicId)).toEqual([
      'ask-assistant',
      'manage-assistant'
    ]);
    expect(assistant.help?.topics?.find((topic) => topic.topicId === 'ask-assistant')?.commands).toBeUndefined();
    const askAssistant = assistant.help?.topics?.find((topic) => topic.topicId === 'ask-assistant');
    const askAssistantHelp = [
      ...(askAssistant?.instructionKeys ?? []),
      ...(askAssistant?.exampleKeys ?? [])
    ].map((key) => assistant.defaultMessages[key]).join('\n');
    expect(askAssistantHelp).toContain('Private chats — new conversation: Send a normal message.');
    expect(askAssistantHelp).toContain(
      'Private chats — continuing a conversation: Reply to an assistant message.'
    );
    expect(askAssistantHelp).toContain(
      'Groups — new conversation: Mention the assistant in your message.'
    );
    expect(askAssistantHelp).toContain(
      'Groups — continuing a conversation: Reply to an assistant message and mention the assistant again.'
    );
    expect(askAssistantHelp).toContain(
      'Use /cancel to stop the current assistant request, pending approval, or guided interaction.'
    );
    expect(askAssistantHelp).toContain(
      'Use /help or /help <question> to browse available features or ask how to do something.'
    );
    expect(askAssistantHelp).not.toContain('/stop');
    expect(askAssistantHelp).not.toContain('exact name');
    expect(askAssistantHelp).not.toContain('Climbing Community:');

    const ptAssistantMessages = JSON.parse(readFileSync(
      path.join(process.cwd(), 'language-packs/pt-PT/official.nl-assistant.json'),
      'utf8'
    )) as Record<string, string>;
    const ptAskAssistantHelp = [
      ...(askAssistant?.instructionKeys ?? []),
      ...(askAssistant?.exampleKeys ?? [])
    ].map((key) => ptAssistantMessages[key]).join('\n');
    expect(ptAskAssistantHelp).toContain(
      'Conversas privadas — nova conversa: envia uma mensagem normal.'
    );
    expect(ptAskAssistantHelp).toContain(
      'Conversas privadas — continuar uma conversa: responde a uma mensagem do assistente.'
    );
    expect(ptAskAssistantHelp).toContain(
      'Grupos — nova conversa: menciona o assistente na tua mensagem.'
    );
    expect(ptAskAssistantHelp).toContain(
      'Grupos — continuar uma conversa: responde a uma mensagem do assistente e volta a mencionar o assistente.'
    );
    expect(ptAskAssistantHelp).toContain(
      'Usa /cancel para interromper o pedido atual ao assistente, uma aprovação pendente ou uma interação guiada.'
    );
    expect(ptAskAssistantHelp).toContain(
      'Usa /help ou /help <pergunta> para explorar as funcionalidades disponíveis ou perguntar como fazer algo.'
    );
    expect(ptAskAssistantHelp).not.toContain('/stop');
    expect(ptAskAssistantHelp).not.toContain('nome exato');
    expect(ptAskAssistantHelp).not.toContain('Comunidade de Escalada:');

    const doas = OFFICIAL_PLUGINS.find((plugin) => plugin.manifest.pluginId === 'official.doas')!.manifest;
    expect(doas.help?.topics?.map((topic) => topic.topicId)).toEqual([
      'messages',
      'members',
      'settings',
      'invites',
      'communities',
      'lifecycle'
    ]);
  });

  it('rejects official plugins with incomplete language catalogs', () => {
    const plugin = OFFICIAL_PLUGINS[0]!;
    expect(() => validateOfficialPluginLanguageCatalog({
      ...plugin,
      manifest: {
        ...plugin.manifest,
        defaultMessages: {}
      }
    })).toThrow('must define a default message catalog');

    expect(() => validateOfficialPluginLanguageCatalog({
      ...plugin,
      manifest: {
        ...plugin.manifest,
        defaultMessages: {
          'other.namespace.description': 'Wrong namespace.'
        },
        descriptionKey: 'other.namespace.description'
      }
    })).toThrow('descriptionKey must be under');

    expect(() => validateOfficialPluginLanguageCatalog({
      ...plugin,
      manifest: {
        ...plugin.manifest,
        defaultMessages: {
          [plugin.manifest.descriptionKey]: plugin.manifest.defaultMessages[plugin.manifest.descriptionKey] ?? '',
          'other.namespace.extra': 'Wrong namespace.'
        }
      }
    })).toThrow('must be under');
  });

  it('rejects duplicate official language namespaces', () => {
    const [first, second] = OFFICIAL_PLUGINS;
    expect(() => defineOfficialPlugins([
      first!,
      {
        ...second!,
        manifest: {
          ...second!.manifest,
          messageNamespace: first!.manifest.messageNamespace
        }
      }
    ])).toThrow('Duplicate official plugin message namespace');
  });

  it('requires an installed package and never substitutes an embedded optional implementation', async () => {
    const pluginId = 'official.community-events';
    const db = { pluginInstallation: { findMany: async () => [{
      pluginId, version: '0.15.1', status: 'INSTALLED', trustLevel: 'OFFICIAL', installedPath: null, packageManifestJson: {}
    }] } };
    const runtime = await new PluginRuntimeLoader({ db: db as never, bundledPlugins: BUNDLED_PLUGIN_SOURCES,
      policy: { allowLocalDev: false, allowUnverifiedLoad: false, trustedPublicKeys: [] } }).loadPlugins();
    expect(runtime.plugins.map(plugin => plugin.manifest.pluginId)).toEqual(bundledOfficialPluginIds);
    expect(runtime.skipped).toEqual([{ pluginId, reason: 'not loadable by trust or compatibility policy' }]);
  });

  it('does not import transport or old plugin paths from official plugins', () => {
    const source = officialSource();

    expect(source).not.toMatch(/from ['"].*wa\//);
    expect(source).not.toContain('TransportAdapter');
    expect(source).not.toContain('transport.');
  });
});

function officialSource(): string {
  const root = path.join(process.cwd(), 'src/plugins/official');
  const files = listFiles(root).filter((file) => file.endsWith('.ts'));
  return files.map((file) => readFileSync(file, 'utf8')).join('\n');
}

function listFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((entry) => {
    const fullPath = path.join(dir, entry);
    return statSync(fullPath).isDirectory() ? listFiles(fullPath) : [fullPath];
  });
}
