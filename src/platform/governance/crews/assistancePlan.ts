import { departureReason } from '../units/chatDepartures';

export interface DutyMember {
  botId: string;
  binding: string;
  enabled: boolean;
  canAct: boolean;
  canAdd: boolean;
  canPromote: boolean;
  needsAdmin: boolean;
  enrollmentStatus: string;
  whatsAppDeparture: string | null;
  standsAside: boolean;
  member?: boolean | undefined;
  admin?: boolean | undefined;
  finish: number;
  setup: number;
}

export type Preparation = { target: DutyMember; via: DutyMember; operation: 'refresh' | 'add' | 'promote' };

export function mayPrepare(member: Pick<DutyMember,'enrollmentStatus'|'whatsAppDeparture'|'standsAside'>) {
  const departure = departureReason(member);
  return !member.standsAside && member.enrollmentStatus !== 'IGNORED' && (!departure || departure === 'left');
}

export function policyAllows(policy: string, operation: Preparation['operation']) {
  return operation === 'refresh' || policy === 'ADMIN' || (policy === 'MEMBERSHIP' && operation === 'add');
}

/** Times are absolute completion forecasts. Setup is the additional paced time for verification and changes. */
export function planDuty(members: DutyMember[], deadline?: number) {
  const ready = members.filter(m => m.enabled && m.canAct && mayPrepare(m) && !departureReason(m));
  const baseline = Math.min(...ready.map(m => m.finish));
  const required = !ready.length || (deadline !== undefined && baseline > deadline);
  const helpers = members.filter(m => m.enrollmentStatus === 'ENROLLED' && !m.standsAside && !m.whatsAppDeparture && m.member);
  const paths: (Preparation & { done: number })[] = [];
  for (const target of members) {
    if (!target.enabled || target.canAct || !mayPrepare(target)) continue;
    const operation = departureReason(target) || target.member === false || target.enrollmentStatus === 'ABSENT'
      ? 'add' : target.member && target.needsAdmin && !target.admin ? 'promote' : 'refresh';
    for (const via of operation === 'refresh' ? [target] : helpers) {
      if (operation === 'add' && (!via.canAdd || via === target)) continue;
      if (operation === 'promote' && (!via.canPromote || via === target)) continue;
      const done = target.finish + via.setup * (operation === 'add' && target.needsAdmin ? 2 : 1);
      if (ready.length && (!Number.isFinite(baseline) || !Number.isFinite(done) || done >= baseline)) continue;
      if (!Number.isFinite(done) && operation !== 'refresh') continue;
      paths.push({ target, via, operation, done });
    }
  }
  paths.sort((a,b) => a.done - b.done || a.target.botId.localeCompare(b.target.botId) || a.via.botId.localeCompare(b.via.botId));
  return { required, baseline, best: paths[0], covered: ready.length > 0 };
}
