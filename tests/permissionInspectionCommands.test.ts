import { PermissionEffect } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { registerPermissionCommands } from '../src/adminBot/commands/permissionCommands';
import { PermissionManager, type EffectivePermissionSummary } from '../src/platform/governance/permissions/permissionManager';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { buildHelpMessages } from '../src/adminBot/router/help';
import type { TranslateFn } from '../src/platform/i18n';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { testMessageActor } from './identityAddressTestDouble';

describe('permission inspection commands', () => {
  it('registers visible bot-admin help entries only for eligible callers', () => {
    const router = new CommandRouter();
    registerPermissionCommands(router, {} as never);

    const adminHelp = buildHelpMessages(router.listCommands(), {
      knownType: 'bot_admin',
      accessPlanes: ['bot_admin']
    }, testTranslator()).join('\n');
    const contactHelp = buildHelpMessages(router.listCommands(), {
      knownType: 'bot_contact',
      accessPlanes: []
    }, testTranslator()).join('\n');

    expect(adminHelp).toContain('/pm assignments [@user|scopeId|roleName] - List assignments.');
    expect(adminHelp).toContain('/pm overrides [@user|scopeId|permission.action] - List overrides.');
    expect(adminHelp).toContain('/pm effective @user [scopeId] - Show effective permissions.');
    expect(contactHelp).not.toContain('/pm assignments');
    expect(contactHelp).not.toContain('/pm overrides');
    expect(contactHelp).not.toContain('/pm effective');
  });

  it('does not execute inspection handlers when central authorization denies access', async () => {
    const listAssignments = vi.fn(async () => []);
    const router = new CommandRouter({
      authorize: async () => ({ allowed: false, reason: 'denied' })
    } as never);
    registerPermissionCommands(router, { listAssignments } as unknown as PermissionManager);

    await expect(route(router, '/pm assignments')).resolves.toMatchObject({
      handled: true,
      response: { kind: 'text', text: 'denied' }
    });
    expect(listAssignments).not.toHaveBeenCalled();
  });

  it('formats assignments, supports filters, and truncates long output', async () => {
    const listAssignments = vi.fn(async () => [
      assignment({ id: 'assignment-1', principalWid: 'user@c.us', roleName: 'scope_admin', scopeId: 'scope-1', scopeName: 'Ops' })
    ]);
    const router = permissionRouter({ listAssignments });

    await expect(route(router, '/pm assignments')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'principal=user@c.us role=scope_admin scope=Ops(scope-1) source=roleAssignment created=2026-06-10T00:00:00.000Z'
      }
    });
    expect(listAssignments).toHaveBeenLastCalledWith(undefined);

    await route(router, '/pm assignments user@c.us');
    expect(listAssignments).toHaveBeenLastCalledWith({ kind: 'identity', value: 'user@c.us' });

    await route(router, '/pm assignments scope-1');
    expect(listAssignments).toHaveBeenLastCalledWith({ kind: 'query', value: 'scope-1' });

    await route(router, '/pm assignments scope_admin');
    expect(listAssignments).toHaveBeenLastCalledWith({ kind: 'query', value: 'scope_admin' });

    listAssignments.mockResolvedValueOnce([]);
    await expect(route(router, '/pm assignments')).resolves.toMatchObject({
      response: { kind: 'text', text: 'No current role assignments found.' }
    });

    listAssignments.mockResolvedValueOnce(Array.from({ length: 81 }, (_, index) =>
      assignment({ id: `assignment-${index}`, principalWid: `user-${index}@c.us` })
    ));
    const result = await route(router, '/pm assignments');
    if (result.response?.kind !== 'text' || typeof result.response.text !== 'string') {
      throw new Error('expected text response');
    }
    expect(result.response.text).toContain('Output truncated after 80 line(s).');
    expect(result.response.text.split('\n')).toHaveLength(81);
  });

  it('formats overrides and supports user, scope, and permission filters', async () => {
    const listOverrides = vi.fn(async () => [
      override({ id: 'override-1', principalWid: 'user@c.us', permissionAction: 'permission.inspect', effect: PermissionEffect.DENY })
    ]);
    const router = permissionRouter({ listOverrides });

    await expect(route(router, '/pm overrides')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'principal=user@c.us permission=permission.inspect effect=deny scope=Global(scope-global) created=2026-06-10T00:00:00.000Z'
      }
    });
    expect(listOverrides).toHaveBeenLastCalledWith(undefined);

    await route(router, '/pm overrides user@c.us');
    expect(listOverrides).toHaveBeenLastCalledWith({ kind: 'identity', value: 'user@c.us' });

    await route(router, '/pm overrides scope-1');
    expect(listOverrides).toHaveBeenLastCalledWith({ kind: 'query', value: 'scope-1' });

    await route(router, '/pm overrides permission.inspect');
    expect(listOverrides).toHaveBeenLastCalledWith({ kind: 'query', value: 'permission.inspect' });

    listOverrides.mockResolvedValueOnce([]);
    await expect(route(router, '/pm overrides')).resolves.toMatchObject({
      response: { kind: 'text', text: 'No current permission overrides found.' }
    });
  });

  it('formats effective permission states and usage errors', async () => {
    const effectivePermissions = vi.fn(async (): Promise<EffectivePermissionSummary> => effectiveSummary());
    const router = permissionRouter({ effectivePermissions });

    await expect(route(router, '/pm effective')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Usage: /pm effective @user [scopeId]' }
    });

    await expect(route(router, '/pm effective user@c.us scope-1')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: [
          'principal=Alice (user@c.us)',
          'scope=Ops(scope-1)',
          'broadAccess=none',
          'roles=scope_admin',
          'roleAllows=permission.inspect, plugin.configure',
          'overrideAllows=plugin.enable',
          'overrideDenies=permission.inspect',
          'effectiveAllow=plugin.configure, plugin.enable',
          'effectiveDeny=permission.inspect',
          'notGranted=group.scope.manage',
          'suspended=none',
          'conflicts=permission.inspect: explicit deny overrides grant'
        ].join('\n')
      }
    });
    expect(effectivePermissions).toHaveBeenLastCalledWith('user@c.us', 'scope-1');

    effectivePermissions.mockResolvedValueOnce({ kind: 'scope-not-found', scopeId: 'missing-scope' });
    await expect(route(router, '/pm effective user@c.us missing-scope')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Bot Profile not found: missing-scope' }
    });

    effectivePermissions.mockResolvedValueOnce({ kind: 'principal-not-found', targetWid: 'missing@c.us' });
    await expect(route(router, '/pm effective missing@c.us')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Principal not found: missing@c.us' }
    });
  });

  it('uses explicit scope targets for who-can inspection', async () => {
    const whoCan = vi.fn(async () => ['admin@c.us']);
    const router = new CommandRouter({
      authorize: async () => ({
        allowed: true,
        targets: {
          permission: { kind: 'permission', name: 'permission', id: 'plugin.configure', source: 'position' },
          scope: { kind: 'scope', name: 'scope', id: 'scope-1', source: 'position' }
        },
        remainingArgs: []
      })
    } as never);
    registerPermissionCommands(router, {
      whoCan,
      seedDefaults: vi.fn(),
      listRoles: vi.fn(async () => [])
    } as unknown as PermissionManager);

    await expect(route(router, '/pm who-can plugin.configure scope-1')).resolves.toMatchObject({
      response: { kind: 'text', text: 'admin@c.us' }
    });
    expect(whoCan).toHaveBeenCalledWith('plugin.configure', 'scope-1');
  });

  it('uses explicit scope targets for why inspection', async () => {
    const why = vi.fn(async () => 'allowed by test');
    const router = new CommandRouter({
      authorize: async () => ({
        allowed: true,
        targets: {
          permission: { kind: 'permission', name: 'permission', id: 'plugin.configure', source: 'position' },
          scope: { kind: 'scope', name: 'scope', id: 'scope-1', source: 'flag' }
        },
        remainingArgs: []
      })
    } as never);
    registerPermissionCommands(router, {
      why,
      seedDefaults: vi.fn(),
      listRoles: vi.fn(async () => [])
    } as unknown as PermissionManager);

    await expect(route(router, '/pm why plugin.configure --scope scope-1')).resolves.toMatchObject({
      response: { kind: 'text', text: 'allowed by test' }
    });
    expect(why).toHaveBeenCalledWith('admin@c.us', 'plugin.configure', 'scope-1', undefined, expect.any(Function));
  });

  it('computes effective permissions from role grants and explicit overrides', async () => {
    const db = {
      waIdentity: {
        findUnique: vi.fn(async ({ where }: { where: { wid?: string; id?: string } }) => {
          if (where.wid === 'user@c.us' || where.id === 'identity-1') {
            return {
              id: 'identity-1',
              wid: 'user@c.us',
              displayName: 'Alice',
              firstSeenAt: new Date('2026-06-10T00:00:00.000Z'),
              lastSeenAt: new Date('2026-06-10T00:00:00.000Z'),
              aliases: [],
              subowner: null
            };
          }
          return null;
        })
      },
      waIdentityAlias: {
        findUnique: vi.fn(async () => null)
      },
      botProfile: {
        findUnique: vi.fn(async () => ({ id: 'scope-1', name: 'Ops' })),
        findFirst: vi.fn(async () => ({ id: 'scope-global', name: 'Global' }))
      },
      roleAssignment: {
        findMany: vi.fn(async () => [
          {
            role: {
              name: 'scope_admin',
              permissions: [
                { effect: PermissionEffect.ALLOW, permission: { action: 'permission.inspect' } },
                { effect: PermissionEffect.ALLOW, permission: { action: 'plugin.configure' } }
              ]
            }
          }
        ])
      },
      permissionOverride: {
        findMany: vi.fn(async () => [
          { effect: PermissionEffect.ALLOW, permission: { action: 'plugin.enable' } },
          { effect: PermissionEffect.DENY, permission: { action: 'permission.inspect' } }
        ])
      },
      whatsAppAccount: {
        findFirst: vi.fn(async () => null)
      },
      identityAccessRecord: {
        findFirst: vi.fn(async () => null)
      }
    };
    Object.assign(db, {
      $executeRaw: vi.fn(async () => 1),
      $transaction: vi.fn(async (operation: (tx: typeof db) => Promise<unknown>) => operation(db))
    });
    const manager = new PermissionManager(db as never);

    await expect(manager.effectivePermissions('user@c.us', 'scope-1')).resolves.toMatchObject({
      kind: 'ok',
      principalWid: 'user@c.us',
      scopeId: 'scope-1',
      roles: ['scope_admin'],
      roleAllows: ['permission.inspect', 'plugin.configure'],
      overrideAllows: ['plugin.enable'],
      overrideDenies: ['permission.inspect'],
      effectiveAllows: ['plugin.configure', 'plugin.enable'],
      effectiveDenies: ['permission.inspect'],
      conflicts: ['permission.inspect: explicit deny overrides grant']
    });
  });

  it('reports active bot-admin access records as broad effective permission access', async () => {
    const db = {
      waIdentity: {
        findUnique: vi.fn(async ({ where }: { where: { wid?: string; id?: string } }) => {
          if (where.wid === 'admin@c.us' || where.id === 'identity-admin') {
            return {
              id: 'identity-admin',
              wid: 'admin@c.us',
              displayName: 'Admin',
              firstSeenAt: new Date('2026-06-10T00:00:00.000Z'),
              lastSeenAt: new Date('2026-06-10T00:00:00.000Z'),
              aliases: [],
              subowner: null
            };
          }
          return null;
        })
      },
      waIdentityAlias: {
        findUnique: vi.fn(async () => null)
      },
      botProfile: {
        findUnique: vi.fn(async () => ({ id: 'scope-1', name: 'Ops' })),
        findFirst: vi.fn(async () => ({ id: 'scope-global', name: 'Global' }))
      },
      roleAssignment: {
        findMany: vi.fn(async () => [])
      },
      permissionOverride: {
        findMany: vi.fn(async () => [])
      },
      whatsAppAccount: {
        findFirst: vi.fn(async () => null)
      },
      identityAccessRecord: {
        findFirst: vi.fn(async () => ({ id: 'access-1' }))
      }
    };
    Object.assign(db, {
      $executeRaw: vi.fn(async () => 1),
      $transaction: vi.fn(async (operation: (tx: typeof db) => Promise<unknown>) => operation(db))
    });
    const manager = new PermissionManager(db as never);

    await expect(manager.effectivePermissions('admin@c.us', 'scope-1')).resolves.toMatchObject({
      kind: 'ok',
      effectiveAllows: [],
      notGranted: expect.arrayContaining(['permission.inspect', 'plugin.enable'])
    });
  });
});

function permissionRouter(overrides: Partial<PermissionManager>): CommandRouter {
  const router = new CommandRouter({
    authorize: async () => ({ allowed: true })
  } as never);
  registerPermissionCommands(router, {
    seedDefaults: vi.fn(),
    listRoles: vi.fn(async () => []),
    grantRole: vi.fn(),
    revokeRole: vi.fn(),
    permissionMatrix: vi.fn(async () => ''),
    whoCan: vi.fn(async () => []),
    why: vi.fn(async () => ''),
    listAssignments: vi.fn(async () => []),
    listOverrides: vi.fn(async () => []),
    effectivePermissions: vi.fn(async () => effectiveSummary()),
    ...overrides
  } as unknown as PermissionManager);
  return router;
}

function assignment(input: Partial<{
  id: string;
  principalWid: string;
  principalDisplayName: string;
  roleName: string;
  scopeId: string;
  scopeName: string;
  createdAt: Date;
}>) {
  return {
    id: input.id ?? 'assignment-1',
    principalWid: input.principalWid ?? 'user@c.us',
    principalDisplayName: input.principalDisplayName,
    roleName: input.roleName ?? 'member',
    scopeId: input.scopeId ?? 'scope-global',
    scopeName: input.scopeName ?? 'Global',
    createdAt: input.createdAt ?? new Date('2026-06-10T00:00:00.000Z')
  };
}

function override(input: Partial<{
  id: string;
  principalIdentityId: string;
  principalWid: string;
  principalDisplayName: string;
  permissionAction: string;
  effect: PermissionEffect;
  scopeId: string;
  scopeName: string;
  createdAt: Date;
}>) {
  return {
    id: input.id ?? 'override-1',
    principalIdentityId: input.principalIdentityId ?? 'identity-user',
    principalWid: input.principalWid ?? 'user@c.us',
    principalDisplayName: input.principalDisplayName,
    permissionAction: input.permissionAction ?? 'permission.inspect',
    effect: input.effect ?? PermissionEffect.ALLOW,
    scopeId: input.scopeId ?? 'scope-global',
    scopeName: input.scopeName ?? 'Global',
    createdAt: input.createdAt ?? new Date('2026-06-10T00:00:00.000Z')
  };
}

function effectiveSummary(): EffectivePermissionSummary {
  return {
    kind: 'ok',
    principalWid: 'user@c.us',
    principalDisplayName: 'Alice',
    scopeId: 'scope-1',
    scopeName: 'Ops',
    roles: ['scope_admin'],
    roleAllows: ['permission.inspect', 'plugin.configure'],
    overrideAllows: ['plugin.enable'],
    overrideDenies: ['permission.inspect'],
    effectiveAllows: ['plugin.configure', 'plugin.enable'],
    effectiveDenies: ['permission.inspect'],
    notGranted: ['group.scope.manage'],
    conflicts: ['permission.inspect: explicit deny overrides grant'],
    suspended: [],
    actorIsOwner: false,
    actorIsSubowner: false
  };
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
    actor: testMessageActor('admin@c.us')
  });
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
    mentions: [],
    context: 'private'
  };
}

function testTranslator(): TranslateFn {
  const messages: Record<string, string> = {
    'core.help.noneAvailable': 'Help\nNo commands are available for your current access plane.',
    'core.help.dangerousSuffix': ' [dangerous]',
    'core.help.family.permissions': 'Permissions',
    'core.help.description.permissionRoles': 'List roles.',
    'core.help.description.permissionGrant': 'Grant role.',
    'core.help.description.permissionRevoke': 'Revoke role.',
    'core.help.description.permissionAssignments': 'List assignments.',
    'core.help.description.permissionOverrides': 'List overrides.',
    'core.help.description.permissionEffective': 'Show effective permissions.',
    'core.help.description.permissionMatrix': 'Show matrix.',
    'core.help.description.permissionWhoCan': 'Show who can.',
    'core.help.description.permissionWhy': 'Explain.',
    'core.help.description.permissionSimulate': 'Simulate.'
  };
  return (key) => messages[key] ?? key;
}
