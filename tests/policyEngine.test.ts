import { describe, expect, it } from 'vitest';
import { evaluatePolicySnapshot } from '../src/authz/policyEngine';
import { canActorTarget, highestRoleLevel } from '../src/authz/roleHierarchy';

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

  it('protects equal or higher role targets unless actor is subowner', () => {
    expect(canActorTarget({ actorRoles: ['member'], targetRoles: ['scope_admin'] })).toBe(false);
    expect(canActorTarget({ actorRoles: ['member'], targetRoles: ['scope_admin'], actorIsSubowner: true })).toBe(true);
    expect(highestRoleLevel(['member'])).toBeLessThan(highestRoleLevel(['scope_admin']));
  });
});
