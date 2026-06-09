import { describe, expect, it } from 'vitest';
import { evaluatePolicySnapshot } from '../src/authz/policyEngine';
import { canActorTarget, highestRoleLevel } from '../src/authz/roleHierarchy';

describe('policy engine', () => {
  it('allows an action granted by role permission', () => {
    const decision = evaluatePolicySnapshot({
      actorWid: 'user@c.us',
      action: 'poll.create',
      actorRoles: ['poll_manager'],
      actorPermissionEffects: [],
      rolePermissionEffects: ['ALLOW']
    });
    expect(decision.allowed).toBe(true);
  });

  it('denies when a feature is disabled', () => {
    const decision = evaluatePolicySnapshot({
      actorWid: 'user@c.us',
      action: 'poll.create',
      featureId: 'polls.core',
      featureEnabled: false,
      actorRoles: ['poll_manager'],
      actorPermissionEffects: [],
      rolePermissionEffects: ['ALLOW']
    });
    expect(decision.allowed).toBe(false);
    expect(decision.reasons.join(' ')).toContain('disabled');
  });

  it('honors explicit deny overrides', () => {
    const decision = evaluatePolicySnapshot({
      actorWid: 'user@c.us',
      action: 'mod.warn',
      actorRoles: ['moderator'],
      actorPermissionEffects: ['DENY'],
      rolePermissionEffects: ['ALLOW']
    });
    expect(decision.allowed).toBe(false);
  });

  it('protects equal or higher role targets unless actor is subowner', () => {
    expect(canActorTarget({ actorRoles: ['moderator'], targetRoles: ['scope_admin'] })).toBe(false);
    expect(canActorTarget({ actorRoles: ['moderator'], targetRoles: ['scope_admin'], actorIsSubowner: true })).toBe(true);
    expect(highestRoleLevel(['member'])).toBeLessThan(highestRoleLevel(['moderator']));
  });
});
