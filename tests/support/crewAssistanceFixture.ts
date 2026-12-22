import { expect } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import type { BotJobQueue } from '../../src/platform/jobs/queue';
import { CrewAssistanceService } from '../../src/platform/governance/crews/crewAssistance';
import { changeUnit, unitDirectory } from '../../src/platform/operatorConsole/unitDirectory';

/** The migrated 'one' unit in unitAuthority.test has two members and a shared plugin. No transport is used. */
export async function assistanceFixture(db: PrismaClient, identityId: string) {
  const unitId = 'one', chatId = 'one@g.us';
  const unit = () => unitDirectory(db).then(d => d.managed.find(u => u.id === unitId)!);
  const old = Array.from({ length: 9 }, (_, i) => ({ unitId, chatId: 'old-event-' + i + '@g.us', origin: 'GOVERNOR_DERIVED' as const }));
  await db.unitChat.createMany({ data: old });
  await db.groupRegistry.createMany({ data: old.flatMap(c => ['a','b'].map(runtimeBindingId => ({
    runtimeBindingId, chatId: c.chatId, displayName: 'Old event', enrollmentStatus: 'LEFT' as const
  }))) });
  const before = await unit();
  expect(before.chats.filter(c => c.lifecycle === 'Former')).toHaveLength(9);
  expect(before.gaps).toBe(0);
  expect(before.members.flatMap(m => m.coverage.filter(c => c.status === 'Reason unknown'))).toHaveLength(18);
  await db.unitChat.deleteMany({ where: { chatId: { in: old.map(c => c.chatId) } } });
  await db.groupRegistry.deleteMany({ where: { chatId: { in: old.map(c => c.chatId) } } });

  const row = (runtimeBindingId: string) => db.groupRegistry.findUniqueOrThrow({
    where: { runtimeBindingId_chatId: { runtimeBindingId, chatId } } });
  const source = await row('a'), target = await row('b');
  await db.groupCapabilitySnapshot.create({ data: { groupId: source.id, botIsMember: true, botIsAdmin: true,
    canSend: true, canAddMembers: true, canPromoteDemote: true } });
  await db.groupCapabilitySnapshot.create({ data: { groupId: target.id, botIsMember: false } });
  const payload = { pluginId: 'schedule', groupWid: chatId, unitId, jobName: 'test', payload: {},
    assistance: { transferable: true, calls: 10 } };
  const job = { id: 'scheduled', timestamp: Date.now(), delay: 5000, data: { type: 'plugin.job', payload },
    getState: async () => 'delayed' } as Awaited<ReturnType<BotJobQueue['getJob']>>;
  let additions = 0, joined = false, pending = false, promotions = 0;
  const errors: unknown[] = [];
  const runtime = (binding: string, observeOnly = false, cancelled = false) => new CrewAssistanceService(db, {
    binding, enabled: () => true, warn: e => errors.push(e), observeOnly, job: async (_source, id) => cancelled ? undefined : ({ ...job!, id }),
    outlook: async (account, lane, _calls, now) => ({ startAt: now, queued: 0,
      doneAt: now + (account === 'a' && lane === 'groupMessage' ? 100000 : 0) }),
    capabilities: async () => ({ botIsMember: joined, botIsAdmin: promotions > 0, canSend: true }),
    refresh: async () => db.groupCapabilitySnapshot.create({ data: { groupId: target.id, botIsMember: joined, botIsAdmin: promotions > 0, canSend: true } }),
    operations: {
      groupLiveDetail: async () => ({ observedAt: new Date().toISOString(), capabilities: { canAddMembers: true, canPromoteDemote: true },
        participants: joined ? [{ identityId, wid: 'target@c.us', isAdmin: promotions > 0 }] : [] }),
      addWhatsappGroupParticipants: async () => { additions++; joined = !pending; },
      setWhatsappGroupParticipantAdmin: async () => { promotions++; }
    }
  });
  const a = runtime('a'), b = runtime('b');
  await a.scheduled(job);
  await a.scan();
  const offer = (await unit()).duties[0]!;
  expect(offer).toMatchObject({ status: 'Approval required', required: false, operation: 'add' });
  expect((await unit()).gaps).toBe(0);
  expect(additions).toBe(0);
  const approval = { action: 'assistanceDecision' as const, unitId, revision: 1, requestId: offer.id,
    version: offer.version, approve: true, confirm: true as const };
  await changeUnit(db, approval, 'operator');
  await expect(changeUnit(db, approval, 'operator')).rejects.toThrow('changed');
  await Promise.all([a.scan(), runtime('a').scan()]);
  expect(errors).toEqual([]);
  expect(additions).toBe(1);
  expect((await unit()).duties[0]?.status).toBe('Verifying');
  await db.crewAssistance.update({ where: { id: offer.id }, data: { nextAt: new Date() } });
  await b.scan();
  expect(errors).toEqual([]);
  expect((await unit()).duties[0]?.status).toBe('Covered');
  expect(await db.crewAccessAttempt.count()).toBe(0);
  expect(await db.operatorConsoleNotification.count({ where: { sourceKind: 'crew.assistance' } })).toBe(0);

  // A second duty needs a voluntary return. An ambiguous add result must survive a restart.
  await db.crewAssistance.updateMany({ where: { id: offer.id }, data: { status: 'Closed' } });
  await db.groupRegistry.update({ where: { id: target.id }, data: { enrollmentStatus: 'LEFT', whatsAppDeparture: 'LEFT' } });
  await db.unitAuthority.update({ where: { unitId }, data: { assistancePolicy: 'MEMBERSHIP' } });
  pending = true;
  joined = false;
  const second = { ...job!, id: 'later' };
  // Neither an observation-only runtime nor a cancelled job is allowed to change access.
  const observer = runtime('a', true);
  await observer.scheduled({ ...job!, id: 'preview' });
  await observer.scan();
  const preview = await db.crewAssistance.findFirstOrThrow({ where: { reason: { startsWith: 'Observation only' } } });
  expect(preview.operation).toBe('add');
  expect(additions).toBe(1);
  await db.crewAssistance.update({ where: { id: preview.id }, data: { nextAt: new Date() } });
  await runtime('a', false, true).scan(preview.id);
  expect((await db.crewAssistance.findUniqueOrThrow({ where: { id: preview.id } })).status).toBe('Closed');
  expect(additions).toBe(1);

  await a.scheduled(second);
  await a.scan();
  expect(additions).toBe(2);
  expect(errors.map(String)).toEqual([expect.stringMatching(/not confirmed/)]);
  errors.length = 0;
  const pendingRequest = (await unit()).duties.find(d => d.current && d.id !== offer.id)!;
  const retry = async () => {
    await db.crewAssistance.update({ where: { id: pendingRequest.id }, data: { nextAt: new Date() } });
    await runtime('a').scan();
  };
  await retry();
  expect(additions).toBe(2);
  expect(await db.crewAccessAttempt.count()).toBe(1);
  joined = true;
  await retry();
  await b.scan();
  expect(additions).toBe(2);
  expect(await db.crewAccessAttempt.count()).toBe(0);
  expect((await row('b')).enrollmentStatus).toBe('ENROLLED');
  expect(errors).toEqual([]);
  // Automatic membership alone does not grant administrator privileges.
  await db.groupRegistry.update({ where: { id: target.id }, data: { managementMode: 'MANAGE' } });
  await a.scheduled({ ...job!, id: 'manager' });
  await a.scan();
  const elevation = (await unit()).duties.find(d => d.current && d.operation === 'promote')!;
  expect(elevation).toMatchObject({ status: 'Approval required', required: false });
  expect(promotions).toBe(0);
  await changeUnit(db, { ...approval, requestId: elevation.id, version: elevation.version }, 'operator');
  await a.scan(elevation.id);
  await b.scan(elevation.id);
  expect(errors).toEqual([]);
  expect(promotions).toBe(1);
  expect(additions).toBe(2);
  expect((await unit()).duties.find(d => d.id === elevation.id)?.status).toBe('Covered');
  await db.groupRegistry.update({ where: { id: target.id }, data: { managementMode: target.managementMode } });
  await db.unitAuthority.update({ where: { unitId }, data: { assistancePolicy: 'APPROVAL' } });

  const delivery = await db.outboxMessage.create({ data: {
    runtimeBindingId: 'a', chatId: 'person@lid', dedupeKey: 'fixture-private', status: 'FAILED', payloadJson: {} } });
  await a.privateDuty(unitId, delivery.id, 'Private delivery', new Date());
  expect((await unit()).gaps).toBe(1);
  expect(await db.operatorConsoleNotification.count({ where: { sourceKind: 'crew.assistance', resolvedAt: null } })).toBe(1);
  await db.outboxMessage.update({ where: { id: delivery.id }, data: { status: 'SENT' } });
  await db.crewAssistance.updateMany({ where: { kind: 'Private delivery' }, data: { nextAt: new Date() } });
  await a.scan();
  expect((await unit()).gaps).toBe(0);
  expect(await db.operatorConsoleNotification.count({ where: { sourceKind: 'crew.assistance', resolvedAt: null } })).toBe(0);
  expect(errors).toEqual([]);
}
