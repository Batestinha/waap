import { describe, it, expect } from 'vitest';
import { planDuty, policyAllows, type DutyMember } from '../src/platform/governance/crews/assistancePlan';
import { chatLifecycle, departureReason } from '../src/platform/governance/units/chatDepartures';
import { assistanceHints } from '../src/platform/governance/crews/operationalWorkRecovery';

const a: DutyMember = { botId: 'a', binding: 'sender-a', canAct: true, canAdd: true, canPromote: true, enabled: true,
  member: true, admin: true, needsAdmin: false, enrollmentStatus: 'ENROLLED', whatsAppDeparture: null, standsAside: false, finish: 50, setup: 20 };
const b: DutyMember = { ...a, botId: 'b', binding: 'sender-b', canAct: false, enrollmentStatus: 'ABSENT',
  member: undefined, admin: undefined, finish: 5 };

describe('duty-based crew coverage', () => {
  it('only spends setup time if the new route improves completion', () => {
    expect(planDuty([a,b])).toMatchObject({ required: false, best: { operation: 'add', done: 25 } });
    expect(planDuty([{ ...a, finish: 25 },b]).best).toBeUndefined();
    expect(planDuty([{ ...a, finish: Infinity },b]).best).toBeUndefined();
    expect(planDuty([a,b], 40).required).toBe(true);
    expect(planDuty([a,{ ...b, enabled: false }]).best).toBeUndefined();
  });
  it('chooses a single deterministic sponsor and never promotes unnecessarily', () => {
    const peer = { ...a, botId: 'c', binding: 'c' };
    const missingAdmin = { ...b, member: true, enrollmentStatus: 'ENROLLED', admin: false, needsAdmin: true };
    expect(planDuty([peer,b,a]).best?.via.botId).toBe('a');
    expect(planDuty([a,missingAdmin]).best?.operation).toBe('promote');
    expect(planDuty([a,{ ...missingAdmin, needsAdmin: false }]).best?.operation).toBe('refresh');
    expect(planDuty([{ ...a, canAct: false, enabled: false, canAdd: false },b])).toMatchObject({ required: true, best: undefined });
  });
  it('retains the distinction between historical absence, removal and voluntary departure', () => {
    const old = { ...b, enrollmentStatus: 'LEFT' };
    for (const whatsAppDeparture of [null,'UNKNOWN','REMOVED']) {
      expect(planDuty([a, { ...old, whatsAppDeparture }]).best).toBeUndefined();
    }
    expect(planDuty([a,{ ...old, whatsAppDeparture: 'LEFT' }]).best?.operation).toBe('add');
    expect(planDuty([a,{ ...b, standsAside: true }]).best).toBeUndefined();
    expect(planDuty([a,{ ...b, enrollmentStatus: 'IGNORED' }]).best).toBeUndefined();
    expect(departureReason(old)).toBe('unknown');
    expect(departureReason({ ...a, whatsAppDeparture: 'REMOVED' })).toBe('removed');
    expect(chatLifecycle([old,old], false)).toBe('Former');
    expect(chatLifecycle([old,a], true)).toBe('Dismantled');
    expect(chatLifecycle([old,a], false)).toBe('Current');
    expect(chatLifecycle([],false)).toBe('Unverified');
  });
  it('enforces access policy independently for every step', () => {
    for (const policy of ['APPROVAL','MEMBERSHIP','ADMIN']) {
      expect(policyAllows(policy,'refresh')).toBe(true);
      expect(policyAllows(policy,'add')).toBe(policy !== 'APPROVAL');
      expect(policyAllows(policy,'promote')).toBe(policy === 'ADMIN');
    }
    expect(assistanceHints.safeParse({ transferable: true, calls: -1 }).success).toBe(false);
    expect(assistanceHints.safeParse({ transferable: true, grantAdmin: true }).success).toBe(false);
  });
});
