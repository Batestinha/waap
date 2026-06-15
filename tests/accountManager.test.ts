import { describe, expect, it } from 'vitest';
import { normalizeAccessPlane, normalizeKnownType } from '../src/platform/governance/accounts/accountManager';

describe('account manager command parsing', () => {
  it('normalizes known-type filters', () => {
    expect(normalizeKnownType('bot-admin')).toBe('bot_admin');
    expect(normalizeKnownType('bot_group')).toBe('bot_group');
    expect(normalizeKnownType('unknown')).toBeNull();
  });

  it('normalizes access-plane filters', () => {
    expect(normalizeAccessPlane('group-admin')).toBe('group_admin');
    expect(normalizeAccessPlane('group_member')).toBe('group_member');
    expect(normalizeAccessPlane('bot-contact')).toBeNull();
  });
});
