import { EnrollmentStatus, ManagementMode, ScopeKind } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { registerScopeCommands } from '../src/adminBot/commands/scopeCommands';
import { ScopeManager } from '../src/platform/governance/scopes/scopeManager';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { buildHelpMessages } from '../src/adminBot/router/help';
import type { TranslateFn } from '../src/platform/i18n';
import { MockTransportAdapter, type NormalizedMessage } from '../src/platform/transport/transportTypes';

describe('scope inspection commands', () => {
  it('registers visible bot-admin help entries only for eligible callers', () => {
    const router = new CommandRouter();
    registerScopeCommands(router, {} as never);

    const adminHelp = buildHelpMessages(router.listCommands(), {
      knownType: 'bot_admin',
      accessPlanes: ['bot_admin']
    }, testTranslator()).join('\n');
    const contactHelp = buildHelpMessages(router.listCommands(), {
      knownType: 'bot_contact',
      accessPlanes: []
    }, testTranslator()).join('\n');

    expect(adminHelp).toContain('/scope list - List scopes.');
    expect(adminHelp).toContain('/scope dump [scopeId] - Dump scope.');
    expect(adminHelp).toContain('/scope tree [scopeId] - Show scope tree.');
    expect(adminHelp).toContain('/scope delete scopeId [--confirm] [--detach-groups] [--delete-children] [--clear-plugin-config] [--clear-permissions] [--clear-runtime-data] - Delete scope. [dangerous]');
    expect(contactHelp).not.toContain('/scope');
  });

  it('does not execute handlers when central authorization denies access', async () => {
    const listScopes = vi.fn(async () => []);
    const router = new CommandRouter({
      authorize: async () => ({ allowed: false, reason: 'denied' })
    } as never);
    registerScopeCommands(router, { listScopes } as unknown as ScopeManager);

    await expect(route(router, '/scope list')).resolves.toMatchObject({
      handled: true,
      response: { kind: 'text', text: 'denied' }
    });
    expect(listScopes).not.toHaveBeenCalled();
  });

  it('lists empty and populated scope sets', async () => {
    const emptyRouter = scopeRouter([]);
    await expect(route(emptyRouter, '/scope list')).resolves.toMatchObject({
      response: { kind: 'text', text: 'No scopes found.' }
    });

    const router = scopeRouter([
      scopeRecord({ id: 'scope-b', kind: ScopeKind.SINGLE_GROUP, name: 'Team B', groupCount: 2 }),
      scopeRecord({ id: 'scope-a', kind: ScopeKind.GLOBAL, name: 'Global' })
    ]);

    await expect(route(router, '/scope list')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: [
          'scope-a kind=GLOBAL name=Global parent=none groups=0',
          'scope-b kind=SINGLE_GROUP name=Team B parent=none groups=2'
        ].join('\n')
      }
    });
  });

  it('dumps all scopes by default and supports a single scope target', async () => {
    const router = scopeRouter([
      scopeRecord({
        id: 'scope-root',
        kind: ScopeKind.GLOBAL,
        name: 'Global'
      }),
      scopeRecord({
        id: 'scope-parent',
        kind: ScopeKind.GROUP_BUNDLE,
        name: 'Parent',
        parentScopeId: 'scope-root',
        parentName: 'Global',
        children: [
          { id: 'scope-child', kind: ScopeKind.SINGLE_GROUP, name: 'Child' }
        ],
        groups: [
          group('group-1', '120363000000000001@g.us', 'Ops Group')
        ],
        pluginInstances: [{
          pluginId: 'official.moderation-basic',
          enabled: true,
          configJson: { enabled: true, apiKey: 'secret-value' },
          createdAt: new Date('2026-06-10T10:01:00.000Z'),
          updatedAt: new Date('2026-06-10T10:02:00.000Z')
        }],
        createdAt: new Date('2026-06-10T10:00:00.000Z')
      })
    ]);

    await expect(route(router, '/scope dump missing')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Scope not found: missing' }
    });

    const allResult = await route(router, '/scope dump');
    if (allResult.response?.kind !== 'text' || typeof allResult.response.text !== 'string') {
      throw new Error('expected text response');
    }
    expect(allResult.response.text).toContain('id=scope-root');
    expect(allResult.response.text).toContain('id=scope-parent');

    await expect(route(router, '/scope dump scope-parent')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: [
          'id=scope-parent',
          'name=Parent',
          'kind=GROUP_BUNDLE',
          'parent=Global (scope-root)',
          'createdBy=none',
          'createdAt=2026-06-10T10:00:00.000Z',
          'children=Child (scope-child, SINGLE_GROUP)',
          'groups=Ops Group (id=group-1, chatId=120363000000000001@g.us) status=ENROLLED mode=OBSERVE community=unknown botLastKnown=unknown',
          'pluginInstances=official.moderation-basic enabled=true config={"enabled":true,"apiKey":"[redacted]"} created=2026-06-10T10:01:00.000Z updated=2026-06-10T10:02:00.000Z',
          'pluginIdentityConfigs=none',
          'pluginQuotaUsage=none',
          'pluginDataRecords=none',
          'roleAssignments=none',
          'permissionOverrides=none',
          'languagePacks=none',
          'localePreferences=none',
          'accessRecords=none',
          'flowSessions=none',
          'actionRateLimits=none',
          'communityPolicies=none',
          'auditLogs=none'
        ].join('\n')
      }
    });
  });

  it('renders empty, full, subtree, unknown, and cyclic trees safely', async () => {
    await expect(route(scopeRouter([]), '/scope tree')).resolves.toMatchObject({
      response: { kind: 'text', text: 'No scopes found.' }
    });

    const router = scopeRouter([
      scopeRecord({ id: 'root', kind: ScopeKind.GLOBAL, name: 'Global' }),
      scopeRecord({ id: 'bundle', kind: ScopeKind.GROUP_BUNDLE, name: 'Ops', parentScopeId: 'root', parentName: 'Global' }),
      scopeRecord({ id: 'z-team', kind: ScopeKind.SINGLE_GROUP, name: 'Zulu', parentScopeId: 'bundle', parentName: 'Ops', groupCount: 1 }),
      scopeRecord({ id: 'a-team', kind: ScopeKind.SINGLE_GROUP, name: 'Alpha', parentScopeId: 'bundle', parentName: 'Ops', groupCount: 1 })
    ]);

    await expect(route(router, '/scope tree')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: [
          '- Global (root) kind=GLOBAL groups=0',
          '  - Ops (bundle) kind=GROUP_BUNDLE groups=0',
          '    - Alpha (a-team) kind=SINGLE_GROUP groups=1',
          '    - Zulu (z-team) kind=SINGLE_GROUP groups=1'
        ].join('\n')
      }
    });
    await expect(route(router, '/scope tree bundle')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: [
          '- Ops (bundle) kind=GROUP_BUNDLE groups=0',
          '  - Alpha (a-team) kind=SINGLE_GROUP groups=1',
          '  - Zulu (z-team) kind=SINGLE_GROUP groups=1'
        ].join('\n')
      }
    });
    await expect(route(router, '/scope tree missing')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Scope not found: missing' }
    });

    const cyclicRouter = scopeRouter([
      scopeRecord({ id: 'a', kind: ScopeKind.GROUP_BUNDLE, name: 'Alpha', parentScopeId: 'b', parentName: 'Beta' }),
      scopeRecord({ id: 'b', kind: ScopeKind.GROUP_BUNDLE, name: 'Beta', parentScopeId: 'a', parentName: 'Alpha' })
    ]);
    await expect(route(cyclicRouter, '/scope tree')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: [
          '- Alpha (a) kind=GROUP_BUNDLE groups=0',
          '  - Beta (b) kind=GROUP_BUNDLE groups=0',
          '    - Alpha (a) kind=GROUP_BUNDLE groups=0 [cycle]'
        ].join('\n')
      }
    });
  });

  it('truncates large tree output with an explicit marker', async () => {
    const records = [
      scopeRecord({ id: 'root', kind: ScopeKind.GLOBAL, name: 'Global' }),
      ...Array.from({ length: 81 }, (_, index) =>
        scopeRecord({
          id: `child-${index.toString().padStart(3, '0')}`,
          kind: ScopeKind.SINGLE_GROUP,
          name: `Child ${index.toString().padStart(3, '0')}`,
          parentScopeId: 'root',
          parentName: 'Global'
        })
      )
    ];

    const result = await route(scopeRouter(records), '/scope tree');

    if (result.response?.kind !== 'text') {
      throw new Error('expected text response');
    }
    if (typeof result.response.text !== 'string') {
      throw new Error('expected string text response');
    }
    expect(result.response.text).toContain('Scope tree truncated after 80 line(s).');
    expect(result.response.text.split('\n')).toHaveLength(81);
  });

  it('routes guarded scope deletion through ScopeManager', async () => {
    const deleteScope = vi.fn(async (_scopeId: string, options: unknown) => ({
      deleted: Boolean((options as { confirm?: boolean }).confirm),
      scopeId: 'scope-a',
      blockers: {
        children: 1,
        groups: 2,
        pluginInstances: 1,
        pluginIdentityConfigs: 0,
        pluginDataRecords: 0,
        roleAssignments: 0,
        permissionOverrides: 1,
        languagePackInstallations: 0,
        localePreferences: 0
      },
      deletedScopeIds: (options as { confirm?: boolean }).confirm ? ['scope-a', 'scope-child'] : []
    }));
    const router = scopeDeleteRouter(deleteScope);

    await expect(route(router, '/scope delete')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Usage: /scope delete scopeId [--confirm] [--detach-groups] [--delete-children] [--clear-plugin-config] [--clear-permissions] [--clear-runtime-data]'
      }
    });
    expect(deleteScope).not.toHaveBeenCalled();

    await expect(route(router, '/scope delete scope-a')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: [
          'Refusing to delete scope scope-a.',
          'children=1 groups=2 pluginInstances=1 permissionOverrides=1',
          'Re-run with --confirm and the cleanup flags needed for the listed blockers.'
        ].join('\n')
      }
    });
    expect(deleteScope).toHaveBeenLastCalledWith('scope-a', {
      confirm: false,
      detachGroups: false,
      deleteChildren: false,
      clearPluginConfig: false,
      clearPermissions: false,
      clearRuntimeData: false
    });

    await expect(route(router, '/scope delete scope-a --confirm --detach-groups --delete-children --clear-plugin-config --clear-permissions --clear-runtime-data')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Deleted 2 scope(s), starting with scope-a.'
      }
    });
    expect(deleteScope).toHaveBeenLastCalledWith('scope-a', {
      confirm: true,
      detachGroups: true,
      deleteChildren: true,
      clearPluginConfig: true,
      clearPermissions: true,
      clearRuntimeData: true
    });
  });
});

function scopeRouter(records: unknown[]): CommandRouter {
  const manager = new ScopeManager({
    scope: {
      findMany: vi.fn(async (args?: { where?: { id?: string } }) =>
        args?.where?.id ? records.filter((record) => (record as { id: string }).id === args.where?.id) : records
      ),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        records.find((record) => (record as { id: string }).id === where.id) ?? null
      )
    }
  } as never);
  const router = new CommandRouter({
    authorize: async () => ({ allowed: true })
  } as never);
  registerScopeCommands(router, manager);
  return router;
}

function scopeDeleteRouter(deleteScope: ReturnType<typeof vi.fn>): CommandRouter {
  const router = new CommandRouter({
    authorize: async () => ({ allowed: true })
  } as never);
  registerScopeCommands(router, { deleteScope } as unknown as ScopeManager);
  return router;
}

async function route(router: CommandRouter, body: string) {
  const command = parseCommand(body);
  if (!command) {
    throw new Error('expected command');
  }
  return router.route({
    message: message(body),
    command,
    transport: new MockTransportAdapter(),
    actor: { wid: 'admin@c.us', aliases: ['admin@c.us'], fromMe: false }
  });
}

function scopeRecord(input: {
  id: string;
  kind: ScopeKind;
  name: string;
  parentScopeId?: string | undefined;
  parentName?: string | undefined;
  groupCount?: number | undefined;
  createdAt?: Date | undefined;
  children?: Array<{ id: string; kind: ScopeKind; name: string }> | undefined;
  groups?: Array<ReturnType<typeof group>> | undefined;
  pluginInstances?: Array<{
    pluginId: string;
    enabled: boolean;
    configJson: unknown;
    createdAt: Date;
    updatedAt: Date;
  }> | undefined;
}) {
  const groups = (input.groups ?? []).map((group) => ({ group }));
  return {
    id: input.id,
    kind: input.kind,
    name: input.name,
    parentScopeId: input.parentScopeId ?? null,
    parent: input.parentScopeId ? { id: input.parentScopeId, name: input.parentName ?? input.parentScopeId } : null,
    createdAt: input.createdAt ?? new Date('2026-06-10T00:00:00.000Z'),
    children: input.children ?? [],
    groups,
    createdBy: null,
    pluginInstances: input.pluginInstances ?? [],
    pluginIdentityConfigs: [],
    pluginQuotaUsages: [],
    roleAssignments: [],
    permissionOverrides: [],
    accessRecords: [],
    flowSessions: [],
    communityPolicies: [],
    auditLogs: [],
    _count: {
      groups: input.groupCount ?? groups.length
    }
  };
}

function group(id: string, chatId: string, displayName: string) {
  return {
    id,
    chatId,
    displayName,
    enrollmentStatus: EnrollmentStatus.ENROLLED,
    managementMode: ManagementMode.OBSERVE
  };
}

function message(body: string): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: 'admin@c.us',
    authorWid: 'admin@c.us',
    senderWid: 'admin@c.us',
    fromMe: false,
    timestamp: new Date('2026-06-10T00:00:00.000Z'),
    type: 'chat',
    body,
    hasMedia: false,
    links: [],
    mentionedWids: [],
    context: 'private'
  };
}

function testTranslator(): TranslateFn {
  const messages: Record<string, string> = {
    'core.help.noneAvailable': 'Help\nNo commands are available for your current access plane.',
    'core.help.dangerousSuffix': ' [dangerous]',
    'core.help.family.scopes': 'Scopes',
    'core.help.description.scopeList': 'List scopes.',
    'core.help.description.scopeDump': 'Dump scope.',
    'core.help.description.scopeTree': 'Show scope tree.',
    'core.help.description.scopeDelete': 'Delete scope.'
  };
  return (key) => messages[key] ?? key;
}
