import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { resolveCommandMetadata, type CommandMetadata } from '../src/adminBot/router/commandMetadata';
import type { RegisteredCommand } from '../src/adminBot/router/commandRouter';
import { assertHelpCoverage, collectHelpCoverageProblems } from '../src/adminBot/router/helpCoverage';
import type { PluginManifest } from '../src/platform/pluginRuntime/manifest';

describe('hierarchical help coverage', () => {
  it('accepts hierarchical command topics and legacy manifest fallback grouping', () => {
    const hierarchical = manifest({
      help: featureHelp(),
      defaultMessages: helpMessages()
    });
    const legacy = manifest({
      pluginId: 'vendor.legacy',
      messageNamespace: 'vendor.legacy',
      descriptionKey: 'vendor.legacy.description',
      commands: ['/legacy run'],
      defaultMessages: {
        'vendor.legacy.description': 'Legacy plugin.',
        'vendor.legacy.help.command': 'Run the legacy plugin.'
      }
    });

    expect(() => assertHelpCoverage([
      registeredCommand('vendor', 'run', 'vendor.plugin', {
        familyKey: 'vendor.plugin.help.family',
        descriptionKey: 'vendor.plugin.help.command',
        featureId: 'vendor-feature',
        topicId: 'run'
      }),
      registeredCommand('legacy', 'run', 'vendor.legacy', {
        familyKey: 'vendor.legacy.help.family',
        descriptionKey: 'vendor.legacy.help.command'
      })
    ], [hierarchical, legacy])).not.toThrow();
  });

  it('rejects stale topic commands, duplicate topics, missing strings, and invalid command hierarchy references', () => {
    const invalid = manifest({
      help: {
        ...featureHelp(),
        topics: [
          featureHelp().topics![0]!,
          {
            ...featureHelp().topics![0]!,
            commands: ['/vendor missing'],
            instructionKeys: ['vendor.plugin.help.missingInstruction']
          }
        ]
      },
      defaultMessages: {
        ...helpMessages(),
        'vendor.plugin.help.summary': ''
      }
    });
    const command = registeredCommand('vendor', 'run', 'vendor.plugin', {
      familyKey: 'vendor.plugin.help.family',
      descriptionKey: 'vendor.plugin.help.missingDescription',
      featureId: 'other-feature',
      topicId: 'missing-topic',
      titleKey: 'vendor.plugin.help.missingTitle',
      exampleKeys: ['vendor.plugin.help.missingExample']
    });

    const validate = () => assertHelpCoverage([command], [invalid]);
    expect(validate).toThrow(/duplicate help topic run/i);
    expect(validate).toThrow(/undeclared command \/vendor missing/i);
    expect(validate).toThrow(/missing default catalog string/i);
    expect(validate).toThrow(/references help feature other-feature/i);
    expect(validate).toThrow(/unknown help topic missing-topic/i);
  });

  it('requires every registered command to have leaf help and a discoverable feature', () => {
    const withoutLeaf = registeredCommand('bare', '*', undefined, undefined);
    const withoutFeature = registeredCommand('blank', '*', undefined, {
      familyKey: '',
      descriptionKey: 'core.blank'
    });

    expect(() => assertHelpCoverage([withoutLeaf, withoutFeature], [])).toThrowError(expect.objectContaining({
      message: expect.stringContaining('/bare is registered without help metadata.')
    }));
    expect(() => assertHelpCoverage([withoutLeaf, withoutFeature], [])).toThrowError(expect.objectContaining({
      message: expect.stringContaining('/blank does not belong to a discoverable help feature.')
    }));
  });

  it('attributes each problem to its plugin, so a runtime can keep running past one plugin\'s stale help', () => {
    const good = manifest({ help: featureHelp(), defaultMessages: helpMessages() });
    const stale = manifest({
      pluginId: 'vendor.news', messageNamespace: 'vendor.news', descriptionKey: 'vendor.news.description',
      commands: ['/news'], defaultMessages: { 'vendor.news.description': 'News.', 'vendor.news.help.command': 'News.' }
    });
    const problems = collectHelpCoverageProblems([
      registeredCommand('vendor', 'run', 'vendor.plugin', {
        familyKey: 'vendor.plugin.help.family', descriptionKey: 'vendor.plugin.help.command', featureId: 'vendor-feature', topicId: 'run'
      }),
      registeredCommand('news', '*', 'vendor.news', {
        familyKey: 'vendor.news.help.family', descriptionKey: 'vendor.news.help.command', featureId: 'vendor.news', topicId: 'news-updates'
      }),
      registeredCommand('bare', '*', undefined, undefined)
    ], [good, stale]);
    expect(problems.core).toEqual(['/bare is registered without help metadata.']);
    expect([...problems.plugins.keys()]).toEqual(['vendor.news']);
    expect(problems.plugins.get('vendor.news')!.join('\n')).toContain('news-updates');
    expect(problems.all).toEqual([...problems.plugins.get('vendor.news')!, ...problems.core].sort((a, b) => problems.all.indexOf(a) - problems.all.indexOf(b)));
    expect(() => assertHelpCoverage([registeredCommand('bare', '*', undefined, undefined)], [])).toThrow('/bare is registered without help metadata.');
  });

  it('assigns stable hierarchical feature and topic IDs to core command families', () => {
    const owner = resolveCommandMetadata({
      plane: 'bot_admin',
      mutation: 'none',
      help: {
        familyKey: 'core.help.family.ownerManagement',
        descriptionKey: 'core.help.owner.list'
      }
    });
    const permission = resolveCommandMetadata({
      plane: 'bot_admin',
      mutation: 'none',
      help: {
        familyKey: 'core.help.family.permissions',
        descriptionKey: 'core.help.permission.list'
      }
    });

    expect(owner.help).toMatchObject({ featureId: 'owner-management', topicId: 'owners' });
    expect(permission.help).toMatchObject({ featureId: 'access-control', topicId: 'permissions' });
  });
});

function registeredCommand(
  namespace: string,
  subcommand: string,
  pluginId: string | undefined,
  help: CommandMetadata['help']
): RegisteredCommand {
  return {
    namespace,
    subcommand,
    registrationOrder: 0,
    metadata: resolveCommandMetadata({
      plane: pluginId ? 'group_operation' : 'system',
      ...(pluginId ? { pluginId } : {}),
      mutation: 'none',
      ...(help ? { help } : {})
    })
  };
}

function manifest(overrides: Partial<PluginManifest> = {}): PluginManifest {
  return {
    pluginId: 'vendor.plugin',
    kind: 'managed_group',
    version: '1.0.0',
    coreApiRange: '>=0.2.0',
    messageNamespace: 'vendor.plugin',
    descriptionKey: 'vendor.plugin.description',
    defaultMessages: {
      'vendor.plugin.description': 'Vendor plugin.',
      'vendor.plugin.help.command': 'Run the vendor plugin.'
    },
    commands: ['/vendor run'],
    requiredPermissions: [],
    requiredBotCapabilities: [],
    configSchema: z.object({}),
    dangerousActions: [],
    backgroundJobs: [],
    cancellation: { workflows: [] },
    ...overrides
  };
}

function featureHelp(): NonNullable<PluginManifest['help']> {
  return {
    featureId: 'vendor-feature',
    titleKey: 'vendor.plugin.help.title',
    summaryKey: 'vendor.plugin.help.summary',
    topics: [{
      topicId: 'run',
      titleKey: 'vendor.plugin.help.run.title',
      summaryKey: 'vendor.plugin.help.run.summary',
      commands: ['/vendor run'],
      instructionKeys: ['vendor.plugin.help.run.instructions'],
      exampleKeys: ['vendor.plugin.help.run.example']
    }]
  };
}

function helpMessages(): PluginManifest['defaultMessages'] {
  return {
    'vendor.plugin.description': 'Vendor plugin.',
    'vendor.plugin.help.command': 'Run the vendor plugin.',
    'vendor.plugin.help.title': 'Vendor feature',
    'vendor.plugin.help.summary': 'Use the vendor feature.',
    'vendor.plugin.help.run.title': 'Run',
    'vendor.plugin.help.run.summary': 'Run the vendor feature.',
    'vendor.plugin.help.run.instructions': 'Use the run command.',
    'vendor.plugin.help.run.example': 'Example: /vendor run'
  };
}
