import { PermissionEffect } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import type { AuditLogger } from '../src/platform/audit/auditLog';
import { registerPermissionCommands } from '../src/adminBot/commands/permissionCommands';
import { PermissionManager } from '../src/platform/governance/permissions/permissionManager';
import type { TranslateFn } from '../src/platform/i18n';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { buildHelpMessages } from '../src/adminBot/router/help';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { testMessageActor } from './identityAddressTestDouble';

vi.mock('../src/platform/db/prisma', () => ({
  prisma: {
    waIdentity: {
      findUnique: vi.fn(async () => null),
      findMany: vi.fn(async () => [])
    }
  }
}));

describe('permission override mutation commands', () => {
  it('registers dangerous bot-admin help entries only for eligible callers', () => {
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

    expect(adminHelp).toContain('/pm allow @user permission.action [scopeId] [reason...] - Allow override. [dangerous]');
    expect(adminHelp).toContain('/pm deny @user permission.action [scopeId] [reason...] - Deny override. [dangerous]');
    expect(adminHelp).toContain('/pm clear-override @user permission.action [scopeId] - Clear override. [dangerous]');
    expect(contactHelp).not.toContain('/pm allow');
    expect(contactHelp).not.toContain('/pm deny');
    expect(contactHelp).not.toContain('/pm clear-override');
  });

  it('does not execute mutation handlers when central authorization denies access', async () => {
    const setOverride = vi.fn();
    const router = new CommandRouter({
      authorize: async () => ({ allowed: false, reason: 'denied' })
    } as never);
    registerPermissionCommands(router, { setOverride } as unknown as PermissionManager);

    await expect(route(router, '/pm allow @target plugin.enable', ['target@c.us'])).resolves.toMatchObject({
      handled: true,
      response: { kind: 'text', text: 'denied' }
    });
    expect(setOverride).not.toHaveBeenCalled();
  });

  it('uses explicit scope targets for role grants and revokes', async () => {
    const grantRole = vi.fn(async () => undefined);
    const revokeRole = vi.fn(async () => 1);
    const router = new CommandRouter({
      authorize: async () => ({
        allowed: true,
        targets: {
          identity: { kind: 'identity', name: 'identity', id: 'target@c.us', source: 'mention' },
          role: { kind: 'role', name: 'role', id: 'scope_admin', source: 'position' },
          scope: { kind: 'scope', name: 'scope', id: 'scope-1', source: 'position' }
        },
        remainingArgs: []
      }),
      enforceRateLimit: async (_context: unknown, _metadata: unknown, decision: unknown) => decision
    } as never);
    registerPermissionCommands(router, {
      grantRole,
      revokeRole
    } as unknown as PermissionManager);

    await route(router, '/pm grant @target scope_admin scope-1', ['target@c.us']);
    expect(grantRole).toHaveBeenCalledWith({
      actorWid: 'admin@c.us',
      targetWid: 'target@c.us',
      roleName: 'scope_admin',
      scopeId: 'scope-1'
    });

    await route(router, '/pm revoke @target scope_admin scope-1', ['target@c.us']);
    expect(revokeRole).toHaveBeenCalledWith({
      actorWid: 'admin@c.us',
      targetWid: 'target@c.us',
      roleName: 'scope_admin',
      scopeId: 'scope-1'
    });
  });

  it('validates and applies explicit allow overrides', async () => {
    const setOverride = vi.fn(async () => mutationResult({ effect: PermissionEffect.ALLOW }));
    const router = permissionRouter({ setOverride });

    await expect(route(router, '/pm allow plugin.enable')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Usage: /pm allow @user permission.action [scopeId] [reason...]' }
    });
    expect(setOverride).not.toHaveBeenCalled();

    await expect(route(router, '/pm allow @target', ['target@c.us'])).resolves.toMatchObject({
      response: { kind: 'text', text: 'Usage: /pm allow @user permission.action [scopeId] [reason...]' }
    });
    expect(setOverride).not.toHaveBeenCalled();

    await expect(route(router, '/pm allow @target plugin.enable scope-1 temporary access', ['target@c.us']))
      .resolves.toMatchObject({
        response: {
          kind: 'text',
          text: [
            'Set allow override for Alice (target@c.us): plugin.enable in Ops (scope-1).',
            'Reason was provided but is not stored by the current schema.'
          ].join('\n')
        }
      });
    expect(setOverride).toHaveBeenLastCalledWith({
      actorWid: 'admin@c.us',
      targetWid: 'target@c.us',
      action: 'plugin.enable',
      effect: PermissionEffect.ALLOW,
      scopeId: 'scope-1',
      reason: 'temporary access'
    });
  });

  it('formats override mutation failures', async () => {
    const setOverride = vi.fn();
    const router = permissionRouter({ setOverride });

    setOverride.mockResolvedValueOnce({ ok: false, reason: 'unknown-permission', action: 'unknown.action' });
    await expect(route(router, '/pm allow @target unknown.action', ['target@c.us'])).resolves.toMatchObject({
      response: { kind: 'text', text: 'Unknown permission action: unknown.action' }
    });

    setOverride.mockResolvedValueOnce({ ok: false, reason: 'scope-not-found', scopeId: 'missing-scope' });
    await expect(route(router, '/pm deny @target plugin.enable missing-scope', ['target@c.us'])).resolves.toMatchObject({
      response: { kind: 'text', text: 'Scope not found: missing-scope' }
    });

    setOverride.mockResolvedValueOnce({
      ok: false,
      reason: 'unsafe-owner-deny',
      targetWid: 'owner@c.us',
      action: 'permission.grant'
    });
    await expect(route(router, '/pm deny owner@c.us permission.grant')).resolves.toMatchObject({
      response: {
        kind: 'text',
        text: 'Refusing to deny owner-critical permission permission.grant for bound owner owner@c.us.'
      }
    });
  });

  it('validates and applies explicit deny overrides', async () => {
    const setOverride = vi.fn(async () => mutationResult({ effect: PermissionEffect.DENY }));
    const router = permissionRouter({ setOverride });

    await expect(route(router, '/pm deny @target plugin.enable scope-1', ['target@c.us']))
      .resolves.toMatchObject({
        response: {
          kind: 'text',
          text: 'Set deny override for Alice (target@c.us): plugin.enable in Ops (scope-1).'
        }
      });
    expect(setOverride).toHaveBeenLastCalledWith({
      actorWid: 'admin@c.us',
      targetWid: 'target@c.us',
      action: 'plugin.enable',
      effect: PermissionEffect.DENY,
      scopeId: 'scope-1'
    });
  });

  it('validates and clears explicit overrides', async () => {
    const clearOverride = vi.fn(async () => clearResult({ cleared: true }));
    const router = permissionRouter({ clearOverride });

    await expect(route(router, '/pm clear-override plugin.enable')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Usage: /pm clear-override @user permission.action [scopeId]' }
    });
    expect(clearOverride).not.toHaveBeenCalled();

    await expect(route(router, '/pm clear-override @target plugin.enable scope-1', ['target@c.us']))
      .resolves.toMatchObject({
        response: {
          kind: 'text',
          text: 'Cleared override for Alice (target@c.us): plugin.enable in Ops (scope-1).'
        }
      });
    expect(clearOverride).toHaveBeenLastCalledWith({
      actorWid: 'admin@c.us',
      targetWid: 'target@c.us',
      action: 'plugin.enable',
      scopeId: 'scope-1'
    });

    clearOverride.mockResolvedValueOnce(clearResult({ cleared: false }));
    await expect(route(router, '/pm clear-override @target plugin.enable scope-1', ['target@c.us']))
      .resolves.toMatchObject({
        response: {
          kind: 'text',
          text: 'No matching override found for Alice (target@c.us): plugin.enable in Ops (scope-1).'
        }
      });
  });

  it('formats clear failures', async () => {
    const clearOverride = vi.fn();
    const router = permissionRouter({ clearOverride });

    clearOverride.mockResolvedValueOnce({ ok: false, reason: 'principal-not-found', targetWid: 'missing@c.us' });
    await expect(route(router, '/pm clear-override missing@c.us plugin.enable')).resolves.toMatchObject({
      response: { kind: 'text', text: 'Principal not found: missing@c.us' }
    });

    clearOverride.mockResolvedValueOnce({ ok: false, reason: 'unknown-permission', action: 'unknown.action' });
    await expect(route(router, '/pm clear-override @target unknown.action', ['target@c.us'])).resolves.toMatchObject({
      response: { kind: 'text', text: 'Unknown permission action: unknown.action' }
    });

    clearOverride.mockResolvedValueOnce({ ok: false, reason: 'scope-not-found', scopeId: 'missing-scope' });
    await expect(route(router, '/pm clear-override @target plugin.enable missing-scope', ['target@c.us']))
      .resolves.toMatchObject({
        response: { kind: 'text', text: 'Scope not found: missing-scope' }
      });
  });

  it('upserts override records and audits successful allow or deny changes', async () => {
    const audit = { record: vi.fn(async () => undefined) };
    const db = permissionOverrideDb();
    const manager = new PermissionManager(db as never, audit as AuditLogger);

    await expect(manager.setOverride({
      actorWid: 'admin@c.us',
      targetWid: 'target@c.us',
      action: 'plugin.enable',
      effect: PermissionEffect.ALLOW,
      scopeId: 'scope-1',
      reason: 'temporary access'
    })).resolves.toMatchObject({
      ok: true,
      targetWid: 'target@c.us',
      action: 'plugin.enable',
      effect: PermissionEffect.ALLOW,
      scopeId: 'scope-1',
      reasonStored: false
    });
    expect(db.permissionOverride.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: {
        identityId_permissionId_scopeId: {
          identityId: 'identity-target',
          permissionId: 'permission-plugin-enable',
          scopeId: 'scope-1'
        }
      },
      update: { effect: PermissionEffect.ALLOW, expiresAt: null }
    }));
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      actorIdentityId: 'identity-admin',
      scopeId: 'scope-1',
      action: 'permission.override.allowed',
      targetJson: expect.objectContaining({
        targetWid: 'target@c.us',
        permission: 'plugin.enable',
        effect: PermissionEffect.ALLOW,
        reason: 'temporary access',
        reasonStored: false
      })
    }));

    await manager.setOverride({
      actorWid: 'admin@c.us',
      targetWid: 'target@c.us',
      action: 'plugin.enable',
      effect: PermissionEffect.DENY,
      scopeId: 'scope-1'
    });
    expect(db.permissionOverride.upsert).toHaveBeenLastCalledWith(expect.objectContaining({
      update: { effect: PermissionEffect.DENY, expiresAt: null }
    }));
    expect(audit.record).toHaveBeenLastCalledWith(expect.objectContaining({
      action: 'permission.override.denied'
    }));
  });

  it('clears override records and audits only when something was removed', async () => {
    const audit = { record: vi.fn(async () => undefined) };
    const db = permissionOverrideDb();
    const manager = new PermissionManager(db as never, audit as AuditLogger);
    await manager.setOverride({
      actorWid: 'admin@c.us',
      targetWid: 'target@c.us',
      action: 'plugin.enable',
      effect: PermissionEffect.ALLOW,
      scopeId: 'scope-1'
    });
    audit.record.mockClear();

    await expect(manager.clearOverride({
      actorWid: 'admin@c.us',
      targetWid: 'target@c.us',
      action: 'plugin.enable',
      scopeId: 'scope-1'
    })).resolves.toMatchObject({
      ok: true,
      cleared: true,
      targetWid: 'target@c.us',
      action: 'plugin.enable',
      scopeId: 'scope-1'
    });
    expect(db.permissionOverride.deleteMany).toHaveBeenCalledWith({
      where: {
        identityId: 'identity-target',
        permissionId: 'permission-plugin-enable',
        scopeId: 'scope-1'
      }
    });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      actorIdentityId: 'identity-admin',
      scopeId: 'scope-1',
      action: 'permission.override.cleared'
    }));

    db.permissionOverride.deleteMany.mockResolvedValueOnce({ count: 0 });
    audit.record.mockClear();
    await expect(manager.clearOverride({
      actorWid: 'admin@c.us',
      targetWid: 'target@c.us',
      action: 'plugin.enable',
      scopeId: 'scope-1'
    })).resolves.toMatchObject({ ok: true, cleared: false });
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('reflects override mutations through inspection and effective-permission reads', async () => {
    const audit = { record: vi.fn(async () => undefined) };
    const db = permissionOverrideDb();
    const manager = new PermissionManager(db as never, audit as AuditLogger);

    await manager.setOverride({
      actorWid: 'admin@c.us',
      targetWid: 'target@c.us',
      action: 'plugin.enable',
      effect: PermissionEffect.ALLOW,
      scopeId: 'scope-1'
    });

    await expect(manager.listOverrides({ kind: 'identity', value: 'target@c.us' })).resolves.toMatchObject([
      {
        principalIdentityId: 'identity-target',
        principalWid: 'target@c.us',
        permissionAction: 'plugin.enable',
        effect: PermissionEffect.ALLOW,
        scopeId: 'scope-1'
      }
    ]);
    await expect(manager.effectivePermissions('target@c.us', 'scope-1')).resolves.toMatchObject({
      kind: 'ok',
      overrideAllows: ['plugin.enable'],
      effectiveAllows: ['plugin.enable']
    });

    await manager.setOverride({
      actorWid: 'admin@c.us',
      targetWid: 'target@c.us',
      action: 'plugin.enable',
      effect: PermissionEffect.DENY,
      scopeId: 'scope-1'
    });

    await expect(manager.listOverrides({ kind: 'identity', value: 'target@c.us' })).resolves.toMatchObject([
      {
        principalIdentityId: 'identity-target',
        principalWid: 'target@c.us',
        permissionAction: 'plugin.enable',
        effect: PermissionEffect.DENY,
        scopeId: 'scope-1'
      }
    ]);
    await expect(manager.effectivePermissions('target@c.us', 'scope-1')).resolves.toMatchObject({
      kind: 'ok',
      overrideDenies: ['plugin.enable'],
      effectiveDenies: ['plugin.enable']
    });

    await manager.clearOverride({
      actorWid: 'admin@c.us',
      targetWid: 'target@c.us',
      action: 'plugin.enable',
      scopeId: 'scope-1'
    });

    await expect(manager.listOverrides({ kind: 'identity', value: 'target@c.us' })).resolves.toEqual([]);
    await expect(manager.effectivePermissions('target@c.us', 'scope-1')).resolves.toMatchObject({
      kind: 'ok',
      overrideAllows: [],
      overrideDenies: []
    });
  });

  it('rejects deny overrides that target owner-critical permissions for a bound owner', async () => {
    const audit = { record: vi.fn(async () => undefined) };
    const db = permissionOverrideDb();
    db.whatsAppSession.findFirst.mockResolvedValueOnce({ id: 'bot-1', wid: 'owner@c.us' });
    const manager = new PermissionManager(db as never, audit as AuditLogger);

    await expect(manager.setOverride({
      actorWid: 'admin@c.us',
      targetWid: 'owner@c.us',
      action: 'permission.grant',
      effect: PermissionEffect.DENY,
      scopeId: 'scope-1'
    })).resolves.toEqual({
      ok: false,
      reason: 'unsafe-owner-deny',
      targetWid: 'owner@c.us',
      action: 'permission.grant'
    });
    expect(db.permissionOverride.upsert).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('atomically reconciles a desired allow set and makes identical retries write-free', async () => {
    const audit = { record: vi.fn(async () => undefined) };
    const db = permissionOverrideDb();
    const manager = new PermissionManager(db as never, audit as AuditLogger);

    await manager.setOverride({
      actorWid: 'admin@c.us',
      targetWid: 'target@c.us',
      action: 'plugin.enable',
      effect: PermissionEffect.ALLOW,
      scopeId: 'scope-1'
    });
    audit.record.mockClear();
    db.permissionOverride.createMany.mockClear();
    db.permissionOverride.updateMany.mockClear();
    db.permissionOverride.deleteMany.mockClear();
    db.$transaction.mockClear();

    await expect(manager.reconcileAllows({
      actorWid: 'admin@c.us',
      action: 'plugin.enable',
      scopeId: 'scope-1',
      identityIds: ['identity-owner', 'identity-target', 'identity-owner'],
      reason: 'Event creation access'
    })).resolves.toMatchObject({
      ok: true,
      identityIds: ['identity-owner', 'identity-target'],
      desiredCount: 2,
      createdCount: 1,
      updatedCount: 0,
      clearedCount: 0,
      unchangedCount: 1,
      changed: true
    });
    // One atomic reconciliation plus the authoritative audit-actor lookup and
    // service-owned identity touch. Provider-less callers may use only an
    // already-persisted principal, so lookup and mutation remain separate.
    expect(db.$transaction).toHaveBeenCalledTimes(3);
    expect(db.permissionOverride.createMany).toHaveBeenCalledWith({
      data: [{
        identityId: 'identity-owner',
        permissionId: 'permission-plugin-enable',
        scopeId: 'scope-1',
        effect: PermissionEffect.ALLOW
      }]
    });
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'permission.overrides.reconciled',
      targetJson: expect.objectContaining({
        identityIds: ['identity-owner', 'identity-target'],
        createdCount: 1,
        clearedCount: 0
      })
    }));

    db.$transaction.mockClear();
    db.permissionOverride.createMany.mockClear();
    db.permissionOverride.updateMany.mockClear();
    db.permissionOverride.deleteMany.mockClear();
    audit.record.mockClear();
    await expect(manager.reconcileAllows({
      actorWid: 'admin@c.us',
      action: 'plugin.enable',
      scopeId: 'scope-1',
      identityIds: ['identity-target', 'identity-owner']
    })).resolves.toMatchObject({
      ok: true,
      changed: false,
      unchangedCount: 2
    });
    // One atomic reconciliation; unchanged retries emit no audit identity lookup.
    expect(db.$transaction).toHaveBeenCalledOnce();
    expect(db.permissionOverride.createMany).not.toHaveBeenCalled();
    expect(db.permissionOverride.updateMany).not.toHaveBeenCalled();
    expect(db.permissionOverride.deleteMany).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();

    await expect(manager.reconcileAllows({
      actorWid: 'admin@c.us',
      action: 'plugin.enable',
      scopeId: 'scope-1',
      identityIds: ['identity-owner']
    })).resolves.toMatchObject({
      ok: true,
      changed: true,
      clearedCount: 1,
      unchangedCount: 1
    });
  });

  it('rejects unknown canonical identity ids without permission writes or audit', async () => {
    const audit = { record: vi.fn(async () => undefined) };
    const db = permissionOverrideDb();
    const manager = new PermissionManager(db as never, audit as AuditLogger);

    await expect(manager.reconcileAllows({
      actorWid: 'admin@c.us',
      action: 'plugin.enable',
      scopeId: 'scope-1',
      identityIds: ['identity-missing']
    })).resolves.toEqual({
      ok: false,
      reason: 'identity-not-found',
      identityIds: ['identity-missing']
    });
    expect(db.permissionOverride.createMany).not.toHaveBeenCalled();
    expect(db.permissionOverride.updateMany).not.toHaveBeenCalled();
    expect(db.permissionOverride.deleteMany).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });

  it('reconciles a permission action rename in one transaction', async () => {
    const audit = { record: vi.fn(async () => undefined) };
    const db = permissionOverrideDb();
    const manager = new PermissionManager(db as never, audit as AuditLogger);
    await manager.setOverride({
      actorWid: 'admin@c.us',
      targetWid: 'target@c.us',
      action: 'plugin.previous',
      effect: PermissionEffect.ALLOW,
      scopeId: 'scope-1'
    });
    await manager.setOverride({
      actorWid: 'admin@c.us',
      targetWid: 'owner@c.us',
      action: 'plugin.previous',
      effect: PermissionEffect.ALLOW,
      scopeId: 'scope-1'
    });
    db.$transaction.mockClear();
    audit.record.mockClear();

    await expect(manager.reconcileAllows({
      actorWid: 'admin@c.us',
      action: 'plugin.enable',
      previousAction: 'plugin.previous',
      scopeId: 'scope-1',
      identityIds: ['identity-target']
    })).resolves.toMatchObject({
      ok: true,
      action: 'plugin.enable',
      previousAction: 'plugin.previous',
      createdCount: 1,
      updatedCount: 0,
      clearedCount: 2,
      currentActionClearedCount: 0,
      previousActionClearedCount: 2,
      changed: true
    });
    // One atomic reconciliation plus the authoritative audit-actor lookup and
    // service-owned identity touch. Provider-less callers may use only an
    // already-persisted principal, so lookup and mutation remain separate.
    expect(db.$transaction).toHaveBeenCalledTimes(3);
    await expect(db.permissionOverride.findMany({
      where: { permissionId: 'permission-plugin-previous', scopeId: 'scope-1' }
    })).resolves.toEqual([]);
    await expect(db.permissionOverride.findMany({
      where: { permissionId: 'permission-plugin-enable', scopeId: 'scope-1' }
    })).resolves.toMatchObject([{
      identityId: 'identity-target',
      effect: PermissionEffect.ALLOW
    }]);
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({
      action: 'permission.overrides.reconciled',
      targetJson: expect.objectContaining({
        permission: 'plugin.enable',
        previousPermission: 'plugin.previous',
        clearedCount: 2,
        previousActionClearedCount: 2
      })
    }));
  });

  it('validates a previous permission action before starting reconciliation', async () => {
    const audit = { record: vi.fn(async () => undefined) };
    const db = permissionOverrideDb();
    const manager = new PermissionManager(db as never, audit as AuditLogger);

    await expect(manager.reconcileAllows({
      actorWid: 'admin@c.us',
      action: 'plugin.enable',
      previousAction: 'plugin.missing',
      scopeId: 'scope-1',
      identityIds: ['identity-target']
    })).resolves.toEqual({
      ok: false,
      reason: 'unknown-permission',
      action: 'plugin.missing'
    });
    expect(db.$transaction).not.toHaveBeenCalled();
    expect(db.permissionOverride.createMany).not.toHaveBeenCalled();
    expect(db.permissionOverride.updateMany).not.toHaveBeenCalled();
    expect(db.permissionOverride.deleteMany).not.toHaveBeenCalled();
    expect(audit.record).not.toHaveBeenCalled();
  });
});

function permissionRouter(overrides: Partial<PermissionManager>): CommandRouter {
  const router = new CommandRouter({
    authorize: async () => ({ allowed: true }),
    enforceRateLimit: async (_context: unknown, _metadata: unknown, decision: unknown) => decision
  } as never);
  registerPermissionCommands(router, {
    seedDefaults: vi.fn(),
    listRoles: vi.fn(async () => []),
    grantRole: vi.fn(),
    revokeRole: vi.fn(),
    setOverride: vi.fn(async () => mutationResult({})),
    clearOverride: vi.fn(async () => clearResult({})),
    permissionMatrix: vi.fn(async () => ''),
    whoCan: vi.fn(async () => []),
    why: vi.fn(async () => ''),
    listAssignments: vi.fn(async () => []),
    listOverrides: vi.fn(async () => []),
    effectivePermissions: vi.fn(),
    ...overrides
  } as unknown as PermissionManager);
  return router;
}

async function route(router: CommandRouter, body: string, mentionedWids: string[] = []) {
  const command = parseCommand(body, mentionedWids);
  if (!command) {
    throw new Error('expected command');
  }
  return router.route({
    message: message(body, mentionedWids),
    command,
    transport: new MockTransportAdapter(),
    actor: testMessageActor('admin@c.us')
  });
}

function message(body: string, mentionedWids: string[] = []): NormalizedMessage {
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
    mentions: mentionedWids.map((wid) => ({ wid, token: `@${wid.split('@')[0]}` })),
    context: 'private'
  };
}

function mutationResult(input: Partial<{
  effect: PermissionEffect;
}>) {
  return {
    ok: true as const,
    targetWid: 'target@c.us',
    targetDisplayName: 'Alice',
    action: 'plugin.enable',
    effect: input.effect ?? PermissionEffect.ALLOW,
    scopeId: 'scope-1',
    scopeName: 'Ops',
    reasonStored: false
  };
}

function clearResult(input: Partial<{
  cleared: boolean;
}>) {
  return {
    ok: true as const,
    cleared: input.cleared ?? true,
    targetWid: 'target@c.us',
    targetDisplayName: 'Alice',
    action: 'plugin.enable',
    scopeId: 'scope-1',
    scopeName: 'Ops'
  };
}

function permissionOverrideDb() {
  const identities = new Map([
    ['identity-admin', identity('identity-admin', 'admin@c.us', 'Admin')],
    ['identity-target', identity('identity-target', 'target@c.us', 'Alice')],
    ['identity-owner', identity('identity-owner', 'owner@c.us', 'Owner')]
  ]);
  const identitiesByWid = new Map([...identities.values()].map((row) => [row.wid, row]));
  const permissions = new Map([
    ['plugin.enable', { id: 'permission-plugin-enable', action: 'plugin.enable' }],
    ['plugin.previous', { id: 'permission-plugin-previous', action: 'plugin.previous' }],
    ['permission.grant', { id: 'permission-grant', action: 'permission.grant' }]
  ]);
  const permissionsById = new Map([...permissions.values()].map((row) => [row.id, row]));
  const scopes = new Map([
    ['scope-1', { id: 'scope-1', name: 'Ops' }],
    ['scope-global', { id: 'scope-global', name: 'Global' }]
  ]);
  const overrides: Array<{
    id: string;
    identityId: string;
    permissionId: string;
    scopeId: string;
    effect: PermissionEffect;
    expiresAt: Date | null;
    createdAt: Date;
  }> = [];

  const db = {
    $executeRaw: vi.fn(async () => 1),
    permission: {
      findUnique: vi.fn(async ({ where }: { where: { action: string } }) => permissions.get(where.action) ?? null)
    },
    scope: {
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) =>
        scopes.get(where.id) ?? null
      ),
      findFirst: vi.fn(async () => scopes.get('scope-global') ?? null)
    },
    waIdentity: {
      findFirst: vi.fn(async ({ where }: { where: { wid?: { in?: string[] } } }) => {
        const wid = where.wid?.in?.find((candidate) => identitiesByWid.has(candidate));
        return wid ? identitiesByWid.get(wid) : null;
      }),
      findUnique: vi.fn(async ({ where }: { where: { wid?: string; id?: string } }) => {
        const row = where.id ? identities.get(where.id) : identitiesByWid.get(where.wid ?? '');
        return row ? { ...row, aliases: [] } : null;
      }),
      findMany: vi.fn(async ({ where }: { where: { id?: { in?: string[] } } }) =>
        (where.id?.in ?? []).flatMap((id) => identities.has(id) ? [{ id }] : [])
      ),
      update: vi.fn(async ({ where }: { where: { id: string } }) => identities.get(where.id)),
      create: vi.fn(async ({ data }: { data: { wid: string; displayName?: string | null } }) => {
        const row = identity(`identity-${data.wid}`, data.wid, data.displayName ?? null);
        identities.set(row.id, row);
        identitiesByWid.set(row.wid, row);
        return row;
      })
    },
    waIdentityAlias: {
      findFirst: vi.fn(async () => null),
      findUnique: vi.fn(async () => null),
      upsert: vi.fn(async () => undefined),
      create: vi.fn(async ({ data }: { data: Record<string, unknown> }) => ({
        id: `alias-${String(data.wid)}`,
        ...data
      })),
      update: vi.fn(async () => undefined)
    },
    permissionOverride: {
      upsert: vi.fn(async (input: {
        where: { identityId_permissionId_scopeId: { identityId: string; permissionId: string; scopeId: string } };
        create: { identityId: string; permissionId: string; scopeId: string; effect: PermissionEffect };
        update: { effect: PermissionEffect; expiresAt: Date | null };
      }) => {
        const key = input.where.identityId_permissionId_scopeId;
        const existing = overrides.find((override) =>
          override.identityId === key.identityId &&
          override.permissionId === key.permissionId &&
          override.scopeId === key.scopeId
        );
        if (existing) {
          existing.effect = input.update.effect;
          existing.expiresAt = input.update.expiresAt;
          return existing;
        }
        const row = {
          id: `override-${overrides.length + 1}`,
          ...input.create,
          expiresAt: null,
          createdAt: new Date('2026-06-10T00:00:00.000Z')
        };
        overrides.push(row);
        return row;
      }),
      createMany: vi.fn(async ({ data }: {
        data: Array<{ identityId: string; permissionId: string; scopeId: string; effect: PermissionEffect }>;
      }) => {
        for (const input of data) {
          overrides.push({
            id: `override-${overrides.length + 1}`,
            ...input,
            expiresAt: null,
            createdAt: new Date('2026-06-10T00:00:00.000Z')
          });
        }
        return { count: data.length };
      }),
      updateMany: vi.fn(async ({ where, data }: {
        where: { identityId?: { in?: string[] }; permissionId?: string; scopeId?: string };
        data: { effect: PermissionEffect; expiresAt: Date | null };
      }) => {
        const matching = overrides.filter((row) =>
          (!where.identityId?.in || where.identityId.in.includes(row.identityId)) &&
          (!where.permissionId || row.permissionId === where.permissionId) &&
          (!where.scopeId || row.scopeId === where.scopeId)
        );
        for (const row of matching) {
          row.effect = data.effect;
          row.expiresAt = data.expiresAt;
        }
        return { count: matching.length };
      }),
      deleteMany: vi.fn(async ({ where }: {
        where: {
          id?: { in?: string[] };
          identityId?: string;
          permissionId?: string;
          scopeId?: string;
        };
      }) => {
        const before = overrides.length;
        for (let index = overrides.length - 1; index >= 0; index -= 1) {
          const row = overrides[index];
          if (
            row &&
            (!where.id?.in || where.id.in.includes(row.id)) &&
            (!where.identityId || row.identityId === where.identityId) &&
            (!where.permissionId || row.permissionId === where.permissionId) &&
            (!where.scopeId || row.scopeId === where.scopeId)
          ) {
            overrides.splice(index, 1);
          }
        }
        return { count: before - overrides.length };
      }),
      findMany: vi.fn(async ({ where }: {
        where: { identityId?: string; permissionId?: string; scopeId?: string; effect?: PermissionEffect };
      }) => overrides
        .filter((row) => !where.identityId || row.identityId === where.identityId)
        .filter((row) => !where.permissionId || row.permissionId === where.permissionId)
        .filter((row) => !where.scopeId || row.scopeId === where.scopeId)
        .filter((row) => !where.effect || row.effect === where.effect)
        .map((row) => ({
          ...row,
          identity: identities.get(row.identityId),
          permission: permissionsById.get(row.permissionId),
          scope: scopes.get(row.scopeId)
        })))
    },
    roleAssignment: {
      findMany: vi.fn(async () => [])
    },
    whatsAppSession: {
      findFirst: vi.fn(async (): Promise<unknown> => null)
    },
    whatsAppAccount: {
      findFirst: vi.fn(async (): Promise<unknown> => null)
    },
    identityAccessRecord: {
      findFirst: vi.fn(async () => null)
    }
  };
  return Object.assign(db, {
    $transaction: vi.fn(async (operation: (tx: typeof db) => Promise<unknown>) => operation(db))
  });
}

function identity(id: string, wid: string, displayName: string | null) {
  return {
    id,
    wid,
    displayName,
    firstSeenAt: new Date('2026-06-10T00:00:00.000Z'),
    lastSeenAt: new Date('2026-06-10T00:00:00.000Z')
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
    'core.help.description.permissionAllow': 'Allow override.',
    'core.help.description.permissionDeny': 'Deny override.',
    'core.help.description.permissionClearOverride': 'Clear override.',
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
