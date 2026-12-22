import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { tmpdir } from 'node:os';
import { describe, expect, it, afterEach } from 'vitest';
import {
  assertPluginPackageDeclaresIdentity,
  assertPluginPackageDeclaresRelationships,
  assertRegistryRelationshipsMatchPackage,
  assertRuntimeManifestMatchesPackage,
  isPackageCompatibleWithCore,
  pluginPackageManifestSchema,
  readPluginPackageManifest
} from '../src/platform/pluginRuntime/manager/pluginPackageManifest';
import { GitClonePluginResolver, NpmPackPluginResolver, type ExecFile } from '../src/platform/pluginRuntime/manager/pluginPackageSource';

const tempDirs: string[] = [];

describe('plugin package manifest', () => {
  afterEach(() => {
    for (const dir of tempDirs.splice(0)) {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('parses a safe manifest without importing plugin code', async () => {
    const dir = tempDir();
    writeFileSync(path.join(dir, 'wa-plugin.json'), JSON.stringify(packageManifest(), null, 2));
    writeFileSync(path.join(dir, 'dist-index-marker.js'), 'throw new Error("must not be imported");');

    await expect(readPluginPackageManifest(dir)).resolves.toMatchObject({
      pluginId: 'vendor.plugin',
      version: '1.2.3',
      coreApiRange: '>=0.1.0',
      entrypoint: 'dist/index.js'
    });
  });

  it('gates panel purposes on the new Core API and preserves historical tools', () => {
    for (const key of ['extensions', 'tools']) {
      const parse = (coreApiRange: string, purpose?: string) => pluginPackageManifestSchema.parse(packageManifest({
        coreApiRange, consoleOperations: [{ operationId: 'vendor.plugin.read', description: 'Read', access: 'read', authorization: 'operator' }],
        operatorConsole: {
          [key]: [{ id: 'delivery', label: 'Delivery', targets: ['group'], panelIds: ['editor'] }],
          panels: [{ id: 'editor', label: 'Editor', description: 'Edit', order: 1, purpose,
            builderId: 'generic.console-view.v1', stateOperation: 'read',
            builderEndpoints: { state: '/api/v1/plugins/vendor.plugin/:unitId/operations/read' } }]
        }
      }));
      expect(() => parse('^0.3.100')).not.toThrow();
      expect(() => parse('*', 'task')).toThrow(/minimum Core API/);
      expect(() => parse('^0.3.100', 'configuration')).toThrow(/minimum Core API/);
      expect(() => parse('^0.3.101')).toThrow(/must declare purpose/);
      expect(() => parse('^0.3.101', 'unknown')).toThrow(/purpose/);
      expect(() => parse('>=0.3.101', 'configuration')).not.toThrow();
      expect(() => parse('~0.3.101', 'task')).not.toThrow();
    }
  });

  it('rejects invalid ids, ranges, and entrypoints', () => {
    expect(() => pluginPackageManifestSchema.parse(packageManifest({ pluginId: 'Vendor.Plugin' })))
      .toThrow();
    expect(() => pluginPackageManifestSchema.parse(packageManifest({ version: 'latest' })))
      .toThrow();
    expect(() => pluginPackageManifestSchema.parse(packageManifest({ coreApiRange: 'next' })))
      .toThrow();
    expect(() => pluginPackageManifestSchema.parse(packageManifest({ entrypoint: '/tmp/plugin.js' })))
      .toThrow();
    expect(() => pluginPackageManifestSchema.parse(packageManifest({ entrypoint: '../plugin.js' })))
      .toThrow();
    expect(() => pluginPackageManifestSchema.parse(packageManifest({ entrypoint: 'dist/../../plugin.js' })))
      .toThrow();
  });

  it('accepts chat contributions only for operator reads owned by the package', () => {
    const operationId = 'vendor.plugin.prepare';
    const chatComposer = [{ id: 'draft', label: 'Draft', targets: ['group'], icon: 'calendar',
      draftKind: 'event', fields: { title: { type: 'string', label: 'Title', required: true } }, prepareOperation: 'prepare' }];
    const operatorConsole = { chatComposer };
    const consoleOperation = { operationId, access: 'read', authorization: 'operator', description: 'Prepare a draft' };
    const read = (op: Record<string, unknown> = {}) => pluginPackageManifestSchema.safeParse(
      packageManifest({ operatorConsole, consoleOperations: [{ ...consoleOperation, ...op }] }));
    expect(read().success).toBe(true);
    expect(read({ access: 'mutation' }).success).toBe(false);
    expect(read({ authorization: 'resource-token' }).success).toBe(false);
    expect(read({ operationId: 'other.plugin.prepare' }).success).toBe(false);
  });

  it('validates role ownership and unique role keys', () => {
    const role = { key: 'group-admin', labelKey: 'role.group.label', descriptionKey: 'role.group.description', permissions: ['vendor.plugin.manage'] };
    expect(() => pluginPackageManifestSchema.parse(packageManifest({ requiredPermissions: ['vendor.plugin.manage'], roles: [role] }))).not.toThrow();
    expect(() => pluginPackageManifestSchema.parse(packageManifest({ roles: [role] }))).toThrow('Role permission must be owned');
    expect(() => pluginPackageManifestSchema.parse(packageManifest({ requiredPermissions: ['vendor.plugin.manage'], roles: [role, role] }))).toThrow('Duplicate plugin role');
    expect(() => pluginPackageManifestSchema.parse(packageManifest({ requiredPermissions: ['permission.grant'], roles: [{ ...role, permissions: ['permission.grant'] }] }))).toThrow('Role permission must be owned');
    expect(() => pluginPackageManifestSchema.parse(packageManifest({ requiredPermissions: ['plugin.community-admin.moderate'], roles: [{ ...role, permissions: ['plugin.community-admin.moderate'] }] }))).toThrow('Role permission must be owned');
  });

  it('requires cancellation metadata and rejects reserved core commands', () => {
    const { cancellation: _cancellation, ...withoutCancellation } = packageManifest();
    expect(() => pluginPackageManifestSchema.parse(withoutCancellation))
      .toThrow();
    for (const command of ['/back', '/cancel', '/stop', '/chatarchive']) {
      expect(() => pluginPackageManifestSchema.parse(packageManifest({ commands: [command] })))
        .toThrow(`reserved core command ${command}`);
    }
  });

  it('reports core compatibility from the package manifest', () => {
    expect(isPackageCompatibleWithCore(packageManifest({ coreApiRange: '^0.4.0' }))).toBe(true);
    expect(isPackageCompatibleWithCore(packageManifest({ coreApiRange: '^0.3.12' }))).toBe(false);
    expect(isPackageCompatibleWithCore(packageManifest({ coreApiRange: '^0.2.0' }))).toBe(false);
    expect(isPackageCompatibleWithCore(packageManifest({ coreApiRange: '^2.0.0' }))).toBe(false);
  });

  it('validates operator-console metadata coverage without importing plugin code', () => {
    const metadata = {
      configPaths: ['enabled', 'limits.maxItems', 'secretToken'],
      controls: [
        {
          path: 'enabled',
          label: 'Enabled',
          description: 'Enable the plugin.',
          order: 10,
          schema: { type: 'boolean' },
          ui: { widget: 'toggle', helpText: 'Enable the plugin.' }
        },
        {
          path: 'limits.maxItems',
          label: 'Max items',
          description: 'Maximum item count.',
          order: 20,
          schema: { type: 'number', unit: 'items', min: 1, max: 100 },
          ui: { widget: 'number', helpText: 'Maximum item count.' }
        },
        {
          path: 'secretToken',
          label: 'Secret token',
          description: 'Token used by the plugin.',
          order: 30,
          schema: { type: 'secret', format: 'token' },
          ui: { widget: 'secret', helpText: 'Token used by the plugin.' },
          sensitivity: { sensitive: true, redact: 'configured-state' }
        }
      ],
      internalConfigPaths: []
    };

    expect(pluginPackageManifestSchema.parse(packageManifest({ operatorConsole: metadata })).operatorConsole)
      .toMatchObject(metadata);
    expect(() => pluginPackageManifestSchema.parse(packageManifest({
      operatorConsole: { ...metadata, configPaths: ['enabled', 'limits.maxItems', 'secretToken', 'orphaned'] }
    }))).toThrow('Missing operator-console coverage');
    expect(() => pluginPackageManifestSchema.parse(packageManifest({
      operatorConsole: { ...metadata, controls: [...metadata.controls, { ...metadata.controls[0], path: 'unknownPath' }] }
    }))).toThrow('Operator-console metadata references unknown config path');
    expect(() => pluginPackageManifestSchema.parse(packageManifest({
      operatorConsole: { ...metadata, controls: [{ ...metadata.controls[0], pluginId: 'other.plugin' }] }
    }))).toThrow('Operator-console control belongs to other.plugin');

    const conditionalControl = {
      path: 'messageTemplate',
      label: 'Message template',
      description: 'Message sent by the plugin.',
      order: 40,
      schema: { type: 'string', max: 500 },
      ui: {
        widget: 'text',
        helpText: 'Configure the message.',
        templateDialect: 'conditional-presence-v1',
        templateActivation: 'when-used',
        templateVariables: [{ token: 'actor', label: 'Actor' }],
        templateConditionVariables: [{ token: 'actor', label: 'Actor' }],
        templateEmptyResult: 'suppress'
      }
    };
    const withConditional = {
      ...metadata,
      configPaths: [...metadata.configPaths, 'messageTemplate'],
      controls: [...metadata.controls, conditionalControl]
    };
    expect(pluginPackageManifestSchema.parse(packageManifest({ operatorConsole: withConditional })).operatorConsole)
      .toMatchObject(withConditional);
    expect(() => pluginPackageManifestSchema.parse(packageManifest({
      operatorConsole: {
        ...withConditional,
        controls: [...metadata.controls, {
          ...conditionalControl,
          ui: { ...conditionalControl.ui, templateEmptyResult: undefined }
        }]
      }
    }))).toThrow('empty-result policy');
    expect(() => pluginPackageManifestSchema.parse(packageManifest({
      operatorConsole: {
        ...withConditional,
        controls: [...metadata.controls, {
          ...conditionalControl,
          schema: { type: 'boolean' }
        }]
      }
    }))).toThrow('string schema');
    expect(() => pluginPackageManifestSchema.parse(packageManifest({
      operatorConsole: {
        ...withConditional,
        controls: [...metadata.controls, {
          ...conditionalControl,
          ui: {
            ...conditionalControl.ui,
            templateConditionVariables: [
              { token: 'actor', label: 'Actor' },
              { token: 'actor', label: 'Actor again' }
            ]
          }
        }]
      }
    }))).toThrow('must be unique');
    expect(() => pluginPackageManifestSchema.parse(packageManifest({
      operatorConsole: {
        ...withConditional,
        controls: [...metadata.controls, {
          ...conditionalControl,
          ui: {
            ...conditionalControl.ui,
            templateDialect: 'token-substitution-v1',
            templateActivation: 'when-condition-used'
          }
        }]
      }
    }))).toThrow('activation mode');
  });

  it('accepts only safe operator-console plugin page renderers', () => {
    const operatorConsole = {
      configPaths: [],
      controls: [],
      pages: [{
        id: 'vendor.plugin.status',
        title: 'Plugin Status',
        description: 'Read-only plugin status.',
        path: '/bot/plugins/vendor.plugin/status',
        apiPath: '/api/v1/plugins/vendor.plugin/status',
        renderer: 'workbench',
        rendererOptions: {
          sections: [{ kind: 'resource', title: 'Status' }]
        },
        order: 10,
        runtimeContext: 'single-required'
      }],
      internalConfigPaths: []
    };

    expect(pluginPackageManifestSchema.parse(packageManifest({ operatorConsole })).operatorConsole.pages)
      .toEqual([expect.objectContaining({
        id: 'vendor.plugin.status',
        renderer: 'workbench',
        apiPath: '/api/v1/plugins/vendor.plugin/status'
      })]);
    expect(() => pluginPackageManifestSchema.parse(packageManifest({
      operatorConsole: {
        ...operatorConsole,
        pages: [{ ...operatorConsole.pages[0], renderer: 'customPluginReact' }]
      }
    }))).toThrow();
    expect(() => pluginPackageManifestSchema.parse(packageManifest({
      operatorConsole: {
        ...operatorConsole,
        pages: [{ ...operatorConsole.pages[0], renderer: 'workbench', apiPath: undefined }]
      }
    }))).toThrow('workbench pages must declare apiPath');
    expect(() => pluginPackageManifestSchema.parse(packageManifest({
      operatorConsole: {
        ...operatorConsole,
        pages: [{ ...operatorConsole.pages[0], apiPath: 'https://example.test/status' }]
      }
    }))).toThrow('API path must stay under /api/v1');
  });

  it('validates plugin database declarations', () => {
    expect(pluginPackageManifestSchema.parse(packageManifest({
      databases: [{ name: 'catalog', engine: 'sqlite', binding: 'account', migrations: 'migrations/catalog' }]
    }))).toMatchObject({
      databases: [{ name: 'catalog', engine: 'sqlite', binding: 'account', migrations: 'migrations/catalog' }]
    });
    expect(() => pluginPackageManifestSchema.parse(packageManifest({
      databases: [{ name: 'Catalog', engine: 'sqlite', binding: 'account', migrations: 'migrations/catalog' }]
    }))).toThrow('Invalid database name');
    expect(() => pluginPackageManifestSchema.parse(packageManifest({
      databases: [
        { name: 'catalog', engine: 'sqlite', binding: 'account', migrations: 'migrations/catalog' },
        { name: 'catalog', engine: 'sqlite', binding: 'account', migrations: 'migrations/other' }
      ]
    }))).toThrow('Duplicate plugin database');
    expect(() => pluginPackageManifestSchema.parse(packageManifest({
      databases: [{ name: 'catalog', engine: 'sqlite', binding: 'account', migrations: '../migrations' }]
    }))).toThrow();
  });

  it('validates service declarations without importing plugin code', () => {
    const parsed = pluginPackageManifestSchema.parse(packageManifest({
      commands: [],
      services: [{
        serviceId: 'vendor.plugin.v1',
        description: 'Vendor plugin API.',
        methods: [{
          name: 'status',
          access: 'read',
          description: 'Read plugin status.'
        }, {
          name: 'mutate',
          access: 'mutation',
          requiredPermissions: ['plugin.configure'],
          timeoutMs: 5000
        }]
      }]
    }));

    expect(parsed.services).toEqual([expect.objectContaining({
      serviceId: 'vendor.plugin.v1',
      methods: [
        expect.objectContaining({ name: 'status', access: 'read' }),
        expect.objectContaining({ name: 'mutate', access: 'mutation', requiredPermissions: ['plugin.configure'] })
      ]
    })]);
    expect(() => pluginPackageManifestSchema.parse(packageManifest({
      services: [{ serviceId: 'vendor.plugin', methods: [{ name: 'status', access: 'read' }] }]
    }))).toThrow('Invalid service id');
    expect(() => pluginPackageManifestSchema.parse(packageManifest({
      services: [{
        serviceId: 'vendor.plugin.v1',
        methods: [
          { name: 'status', access: 'read' },
          { name: 'status', access: 'read' }
        ]
      }]
    }))).toThrow('Duplicate service method');
  });

  it('validates external action declarations without importing plugin code', () => {
    const parsed = pluginPackageManifestSchema.parse(packageManifest({
      commands: [],
      externalActions: [{
        actionId: 'vendor.callback.albumObserved',
        access: 'mutation',
        binding: 'unit',
        description: 'Accept an album callback.',
        timeoutMs: 30_000
      }]
    }));

    expect(parsed.externalActions).toEqual([{
      actionId: 'vendor.callback.albumObserved',
      access: 'mutation',
      binding: 'unit',
      description: 'Accept an album callback.',
      timeoutMs: 30_000
    }]);
    expect(() => pluginPackageManifestSchema.parse(packageManifest({
      externalActions: [{ actionId: 'invalid callback', access: 'read', binding: 'account' }]
    }))).toThrow('Invalid external action id');
    expect(() => pluginPackageManifestSchema.parse(packageManifest({
      externalActions: [
        { actionId: 'vendor.callback.received', access: 'read', binding: 'account' },
        { actionId: 'vendor.callback.received', access: 'mutation', binding: 'unit' }
      ]
    }))).toThrow('Duplicate external action');
  });

  it('requires explicit relationships at admission and still parses legacy installed metadata', () => {
    const legacy = pluginPackageManifestSchema.parse(packageManifest({ dependencies: undefined }));
    expect(legacy.dependencies).toEqual([]);
    expect(() => assertPluginPackageDeclaresRelationships(legacy)).toThrow('must declare dependencies and integrations');
    expect(() => pluginPackageManifestSchema.parse(packageManifest({ integrations: [], dependencies: undefined })))
      .toThrow('Declare dependencies explicitly');
    const declared = pluginPackageManifestSchema.parse(packageManifest({ integrations: [], dependencies: [] }));
    expect(() => assertPluginPackageDeclaresRelationships(declared)).not.toThrow();
  });

  it('rejects optional prerequisites and duplicate or self-referential peer declarations', () => {
    const peer = { pluginId: 'vendor.other', versionRange: '^1.0.0', description: 'Adds calendar links.' };
    expect(() => pluginPackageManifestSchema.parse(packageManifest({ integrations: [peer] }))).toThrow('only once');
    expect(() => pluginPackageManifestSchema.parse(packageManifest({ integrations: [{ ...peer, pluginId: 'vendor.plugin' }], dependencies: [] })))
      .toThrow('declare itself');
    expect(() => pluginPackageManifestSchema.parse(packageManifest({ integrations: [], dependencies: [{ ...peer, optional: true }] })))
      .toThrow('optional peer features');
  });

  it('parses strict optional hierarchical help metadata without changing schema version', () => {
    const help = {
      featureId: 'vendor-feature',
      titleKey: 'vendor.plugin.help.title',
      summaryKey: 'vendor.plugin.help.summary',
      aliases: ['vendor'],
      topics: [{
        topicId: 'run',
        titleKey: 'vendor.plugin.help.run.title',
        summaryKey: 'vendor.plugin.help.run.summary',
        commands: ['/vendor run'],
        instructionKeys: ['vendor.plugin.help.run.instructions'],
        exampleKeys: ['vendor.plugin.help.run.example'],
        keywords: ['execute'],
        availability: {
          invocation: 'either',
          requiredAccessPlane: 'group_member',
          requiredPrincipal: ['active_subowner'],
          permission: 'vendor.run',
          requiresCurrentManagedGroupMembership: true,
          currentManagedGroupMembershipMode: 'effective_unit',
          allowCurrentManagedGroupMemberConfigPath: 'access.allowMembers',
          requiredBotCapabilities: ['canSend']
        }
      }]
    };

    expect(pluginPackageManifestSchema.parse(packageManifest({ help }))).toMatchObject({
      schemaVersion: 1,
      help
    });
    expect(() => pluginPackageManifestSchema.parse(packageManifest({
      help: { ...help, unexpected: true }
    }))).toThrow('Unrecognized key');
    expect(() => pluginPackageManifestSchema.parse(packageManifest({
      help: {
        ...help,
        topics: [help.topics[0], help.topics[0]]
      }
    }))).toThrow('Duplicate help topic run');
    expect(() => pluginPackageManifestSchema.parse(packageManifest({
      help: {
        ...help,
        topics: [{ ...help.topics[0], commands: ['/vendor missing'] }]
      }
    }))).toThrow('Help topic references undeclared command /vendor missing');
  });

  it('makes schemaVersion 2 packages declare a human title and an author', () => {
    const declared = pluginPackageManifestSchema.parse(declaredManifest());
    expect(declared.author).toEqual({ name: 'Vendor Maintainers', url: 'https://github.com/vendor' });
    expect(() => assertPluginPackageDeclaresIdentity(declared)).not.toThrow();
    expect(pluginPackageManifestSchema.parse(declaredManifest({ author: { name: 'Vendor Maintainers' } })).author)
      .toEqual({ name: 'Vendor Maintainers' });

    const { author: _author, ...withoutAuthor } = declaredManifest() as Record<string, unknown>;
    expect(() => pluginPackageManifestSchema.parse(withoutAuthor)).toThrow('Plugin author is required');
    for (const name of ['vendor.plugin', 'other.vendor-plugin', ' Vendor Plugin', '', 'x'.repeat(81)]) {
      expect(() => pluginPackageManifestSchema.parse(declaredManifest({ name })), name).toThrow('Plugin title (name)');
    }
    for (const author of [{ name: '' }, { name: ' Vendor' }, { name: 'Vendor', url: 'http://vendor.example' },
      { name: 'Vendor', url: 'not a url' }, { name: 'Vendor', email: 'v@vendor.example' }, 'Vendor']) {
      expect(() => pluginPackageManifestSchema.parse(declaredManifest({ author })), JSON.stringify(author)).toThrow();
    }
  });

  it('requires an explicit offer list for schema 3 and accepts historical schema 2 metadata', () => {
    expect(() => pluginPackageManifestSchema.parse(declaredManifest({ schemaVersion: 3 }))).toThrow('Declare member subscriptions');
    expect(pluginPackageManifestSchema.parse(declaredManifest({ schemaVersion: 3, memberSubscriptions: [] })).memberSubscriptions).toEqual([]);
    expect(pluginPackageManifestSchema.parse(declaredManifest({ schemaVersion: 2 })).memberSubscriptions).toBeUndefined();
  });

  it('checks catalog-versioned permission declarations against the published package', () => {
    const operationPermissions = [{
      id: 'vendor.plugin.read', action: 'vendor.plugin.read', title: 'Read', description: 'Read the scoped data.',
      titleKey: 'vendor.plugin.read.title', descriptionKey: 'vendor.plugin.read.description', defaultAccess: 'explicit'
    }];
    const manifest = pluginPackageManifestSchema.parse(declaredManifest({
      commands: [], eventSubscriptions: ['message'], dependencies: [], integrations: [], memberSubscriptions: [], operationCatalogVersion: 1,
      requiredPermissions: ['vendor.plugin.read'], operationPermissions
    }));
    const release = { ...manifest };
    const aiTasks = [{ id: 'summarize', descriptionKey: manifest.messageNamespace + '.summary', operation: 'text', requirement: 'required', tier: 'fast' }] as const;
    const withTasks = pluginPackageManifestSchema.parse({ ...manifest, aiTasks });
    expect(() => assertRegistryRelationshipsMatchPackage(release, withTasks)).toThrow('aiTasks');
    expect(() => assertRegistryRelationshipsMatchPackage(withTasks, withTasks)).not.toThrow();
    expect(() => assertRegistryRelationshipsMatchPackage(release, manifest)).not.toThrow();
    expect(() => assertRegistryRelationshipsMatchPackage({ ...release, operationPermissions: [] }, manifest))
      .toThrow('operationPermissions');
    expect(() => assertRegistryRelationshipsMatchPackage({ ...release, operationCatalogVersion: undefined }, manifest))
      .toThrow('operationCatalogVersion');
  });

  it('keeps schemaVersion 1 packages readable but never installable', () => {
    const legacy = pluginPackageManifestSchema.parse(packageManifest());
    expect(legacy.author).toBeUndefined();
    expect(() => assertPluginPackageDeclaresIdentity(legacy))
      .toThrow('vendor.plugin@1.2.3 does not declare its title and author');
    // An author is only meaningful under the contract that requires it.
    expect(() => pluginPackageManifestSchema.parse(packageManifest({ author: { name: 'Vendor Maintainers' } })))
      .toThrow('requires schemaVersion 2');
    expect(() => pluginPackageManifestSchema.parse(packageManifest({ schemaVersion: 3 }))).toThrow();
  });

  it('requires a runtime manifest that repeats its title or author to match the package', () => {
    const safe = pluginPackageManifestSchema.parse(declaredManifest());
    const runtime = {
      pluginId: safe.pluginId, kind: safe.kind, version: safe.version, coreApiRange: safe.coreApiRange,
      messageNamespace: safe.messageNamespace, descriptionKey: safe.descriptionKey,
      defaultMessages: { [safe.descriptionKey]: safe.description }, commands: safe.commands,
      eventSubscriptions: safe.eventSubscriptions, requiredPermissions: safe.requiredPermissions,
      requiredBotCapabilities: safe.requiredBotCapabilities, configSchema: { parse: (value: unknown) => value },
      dangerousActions: safe.dangerousActions, backgroundJobs: safe.backgroundJobs, cancellation: safe.cancellation,
      services: safe.services, dependencies: safe.dependencies, databases: safe.databases, dataVersion: safe.dataVersion
    };
    expect(() => assertRuntimeManifestMatchesPackage(runtime as never, safe)).not.toThrow();
    expect(() => assertRuntimeManifestMatchesPackage({ ...runtime, name: safe.name, author: { ...safe.author, url: undefined, ...safe.author } } as never, safe)).not.toThrow();
    expect(() => assertRuntimeManifestMatchesPackage({ ...runtime, name: 'Other Title' } as never, safe)).toThrow('name');
    expect(() => assertRuntimeManifestMatchesPackage({ ...runtime, author: { name: 'Someone Else' } } as never, safe)).toThrow('author');
  });

  it('verifies runtime manifest fields against safe package metadata', () => {
    const safe = pluginPackageManifestSchema.parse(packageManifest());
    const runtime = {
      pluginId: safe.pluginId,
      kind: safe.kind,
      version: safe.version,
      coreApiRange: safe.coreApiRange,
      messageNamespace: safe.messageNamespace,
      descriptionKey: safe.descriptionKey,
      defaultMessages: { [safe.descriptionKey]: safe.description },
      commands: safe.commands,
      eventSubscriptions: safe.eventSubscriptions,
      requiredPermissions: safe.requiredPermissions,
      requiredBotCapabilities: safe.requiredBotCapabilities,
      configSchema: { parse: (value: unknown) => value },
      dangerousActions: safe.dangerousActions,
      backgroundJobs: safe.backgroundJobs,
      cancellation: safe.cancellation,
      services: safe.services,
      dependencies: safe.dependencies,
      databases: safe.databases,
      dataVersion: safe.dataVersion
    };

    expect(() => assertRuntimeManifestMatchesPackage(runtime as never, safe)).not.toThrow();
    expect(() => assertRuntimeManifestMatchesPackage({
      ...runtime,
      commands: ['/vendor other']
    } as never, safe)).toThrow('commands');

    const hierarchical = pluginPackageManifestSchema.parse(packageManifest({
      help: {
        featureId: 'vendor-feature',
        titleKey: 'vendor.plugin.help.title',
        summaryKey: 'vendor.plugin.help.summary'
      }
    }));
    expect(() => assertRuntimeManifestMatchesPackage({
      ...runtime,
      help: hierarchical.help
    } as never, hierarchical)).not.toThrow();
    expect(() => assertRuntimeManifestMatchesPackage(runtime as never, hierarchical)).toThrow('help');
  });

  it('accepts JSON object key reordering while preserving workflow metadata values and array order', () => {
    const safe = pluginPackageManifestSchema.parse(packageManifest({ workflowActions: [{
      actionId: 'vendor.plugin.run', version: 1, titleKey: 'vendor.plugin.run.title',
      descriptionKey: 'vendor.plugin.run.description', sources: ['assistant'], serviceId: 'vendor.plugin.actions',
      methods: { describe: 'describe', prepare: 'prepare', execute: 'execute', inspect: 'inspect' },
      inputSchema: { type: 'object', properties: { choice: { type: 'string', enum: ['first', 'second'] } }, required: ['choice'] },
      outputSchema: { type: 'object', properties: { done: { type: 'boolean' } } }
    }] }));
    const reordered = (value: unknown): unknown => Array.isArray(value) ? value.map(reordered)
      : value && typeof value === 'object' ? Object.fromEntries(Object.entries(value).reverse()
        .map(([key, item]) => [key, reordered(item)])) : value;
    const stored = pluginPackageManifestSchema.parse(reordered(safe));
    expect(() => assertRuntimeManifestMatchesPackage(safe as never, stored)).not.toThrow();
    for (const schema of [
      { type: 'number', enum: ['first', 'second'] },
      { type: 'string', enum: ['second', 'first'] }
    ]) {
      const altered = structuredClone(stored);
      altered.workflowActions[0]!.inputSchema.properties = { choice: schema };
      expect(() => assertRuntimeManifestMatchesPackage(safe as never, altered)).toThrow('workflowActions');
    }
  });

  it('keeps npm and git source resolution behind mockable execFile resolvers', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    const execFile: ExecFile = async (file, args) => {
      calls.push({ file, args });
      return file === 'npm'
        ? { stdout: 'vendor-plugin-1.0.0.tgz\n', stderr: '' }
        : { stdout: '', stderr: '' };
    };
    const temp = tempDir();

    await expect(new NpmPackPluginResolver(execFile).resolve({ kind: 'npm', uri: '@vendor/plugin' }, temp))
      .resolves.toBe(path.join(temp, 'vendor-plugin-1.0.0.tgz'));
    await expect(new GitClonePluginResolver(execFile).resolve({ kind: 'git', uri: 'ssh://git.example/plugin.git', ref: 'main' }, temp))
      .resolves.toBe(path.join(temp, 'repo'));

    expect(calls).toEqual([
      { file: 'npm', args: ['pack', '@vendor/plugin', '--pack-destination', temp] },
      { file: 'git', args: ['clone', '--depth', '1', '--branch', 'main', 'ssh://git.example/plugin.git', path.join(temp, 'repo')] }
    ]);
  });
});

function tempDir(): string {
  const dir = mkdtempSync(path.join(tmpdir(), 'wa-plugin-package-'));
  tempDirs.push(dir);
  return dir;
}

function declaredManifest(overrides: Record<string, unknown> = {}) {
  return packageManifest({
    schemaVersion: 2,
    author: { name: 'Vendor Maintainers', url: 'https://github.com/vendor' },
    ...overrides
  });
}

function packageManifest(overrides: Record<string, unknown> = {}) {
  return {
    schemaVersion: 1 as const,
    pluginId: 'vendor.plugin',
    name: 'Vendor Plugin',
    description: 'Safe description text',
    kind: 'managed_group' as const,
    version: '1.2.3',
    coreApiRange: '>=0.1.0',
    entrypoint: 'dist/index.js',
    messageNamespace: 'vendor.plugin',
    descriptionKey: 'vendor.plugin.description',
    commands: ['/vendor run'],
    eventSubscriptions: [],
    requiredPermissions: [],
    requiredBotCapabilities: [],
    dangerousActions: [],
    backgroundJobs: [],
    cancellation: { workflows: [] },
    dependencies: [
      { pluginId: 'vendor.other', versionRange: '^1.0.0', optional: false }
    ],
    dataVersion: '1',
    ...overrides
  };
}
