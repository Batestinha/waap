import { describe, expect, it } from 'vitest';
import { KnownAccessPlane } from '@prisma/client';
import { evaluatePolicySnapshot, PolicyEngine } from '../src/platform/governance/authz/policyEngine';
import { canActorTarget, highestRoleLevel } from '../src/platform/governance/authz/roleHierarchy';

describe('policy engine', () => {
  it('allows an action granted by role permission', () => {
    const decision = evaluatePolicySnapshot({
      actorWid: 'user@c.us',
      action: 'permission.inspect',
      actorRoles: ['scope_admin'],
      actorPermissionEffects: [],
      rolePermissionEffects: ['ALLOW']
    });
    expect(decision.allowed).toBe(true);
  });

  it('allows an action granted by bot-admin access plane', () => {
    const decision = evaluatePolicySnapshot({
      actorWid: 'admin@c.us',
      action: 'permission.inspect',
      actorRoles: [],
      actorHasBotAdminAccessPlane: true,
      actorPermissionEffects: [],
      rolePermissionEffects: []
    });
    expect(decision.allowed).toBe(true);
  });

  it('denies when a plugin is disabled', () => {
    const decision = evaluatePolicySnapshot({
      actorWid: 'user@c.us',
      action: 'permission.inspect',
      pluginId: 'example.plugin',
      pluginEnabled: false,
      actorRoles: ['scope_admin'],
      actorPermissionEffects: [],
      rolePermissionEffects: ['ALLOW']
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reasons.join(' ')).toContain('disabled');
  });

  it('denies when current managed group membership is required but absent', () => {
    const decision = evaluatePolicySnapshot({
      actorWid: 'user@c.us',
      action: 'events.create.climbing',
      currentManagedGroupMembershipRequired: true,
      currentManagedGroupMembershipOk: false,
      actorRoles: ['scope_admin'],
      actorPermissionEffects: [],
      rolePermissionEffects: ['ALLOW']
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reasons).toContain('Current managed group membership is required for this action.');
  });

  it('can allow a current managed group member without a per-user permission override', () => {
    const decision = evaluatePolicySnapshot({
      actorWid: 'member@c.us',
      action: 'events.create.climbing',
      currentManagedGroupMembershipRequired: true,
      currentManagedGroupMembershipOk: true,
      allowCurrentManagedGroupMember: true,
      actorRoles: [],
      actorPermissionEffects: [],
      rolePermissionEffects: []
    });
    expect(decision.allowed).toBe(true);
  });

  it('honors explicit deny overrides', () => {
    const decision = evaluatePolicySnapshot({
      actorWid: 'user@c.us',
      action: 'permission.inspect',
      actorRoles: ['scope_admin'],
      actorPermissionEffects: ['DENY'],
      rolePermissionEffects: ['ALLOW']
    });
    expect(decision.allowed).toBe(false);
  });

  it('resolves active bot-admin access records as broad permission grants', async () => {
    const db = {
      waIdentity: {
        findUnique: async ({ where }: { where: { wid?: string; id?: string } }) => {
          if (where.wid === 'admin@c.us' || where.id === 'identity-admin') {
            return {
              id: 'identity-admin',
              wid: 'admin@c.us',
              displayName: null,
              firstSeenAt: new Date('2026-06-10T00:00:00.000Z'),
              lastSeenAt: new Date('2026-06-10T00:00:00.000Z'),
              aliases: [],
              subowner: null
            };
          }
          return null;
        }
      },
      waIdentityAlias: {
        findUnique: async () => null
      },
      permission: {
        findUnique: async ({ where }: { where: { action: string } }) => ({ id: `permission-${where.action}`, action: where.action })
      },
      pluginInstance: {
        findUnique: async () => null
      },
      permissionOverride: {
        findFirst: async () => null,
        findMany: async () => []
      },
      roleAssignment: {
        findMany: async () => []
      },
      whatsAppAccount: {
        findFirst: async () => null
      },
      identityAccessRecord: {
        findMany: async () => [{ id: 'access-1', plane: KnownAccessPlane.BOT_ADMIN }]
      }
    };
    const policy = new PolicyEngine(db as never);

    await expect(policy.explain({
      actorWid: 'admin@c.us',
      action: 'plugin.enable',
      scopeId: 'scope-1'
    })).resolves.toMatchObject({
      allowed: true,
      reasons: ['Allowed to perform plugin.enable.']
    });
  });

  it('protects equal or higher role targets unless actor is subowner', () => {
    expect(canActorTarget({ actorRoles: ['member'], targetRoles: ['scope_admin'] })).toBe(false);
    expect(canActorTarget({ actorRoles: ['member'], targetRoles: ['scope_admin'], actorIsSubowner: true })).toBe(true);
    expect(highestRoleLevel(['member'])).toBeLessThan(highestRoleLevel(['scope_admin']));
  });
});
