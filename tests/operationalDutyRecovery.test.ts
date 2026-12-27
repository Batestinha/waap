import { Prisma, type OperationalAssignment, type OperationalWork, type PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { OperationalAssignments } from '../src/platform/governance/crews/operationalAssignments';
import { operationalArchiveReference, readOperationalArchive, type OperationalRecovery } from '../src/platform/governance/crews/operationalWorkRecovery';
import type { NormalizedMessage } from '../src/platform/transport/transportTypes';

const chatId = '123-456@g.us';
const observedBinding = 'observing-bot';
const servingBinding = 'serving-bot';
const now = new Date();
const pluginId = 'test.plugin';
const intent: OperationalRecovery = { kind: 'participant', pluginId, observedAt: now.toISOString(), event: {
  id: 'group-event', chatId, affectedWids: ['456@lid'], action: 'join', timestamp: now.toISOString()
} };

describe('operational group recovery', () => {
  it('only lets the verified manager claim a membership request and rechecks on takeover', async () => {
    const f = setup();
    const request = { ...intent, event: { ...intent.event, action: 'membership_request' as const } };
    const claim = async () => {
      const [route] = (await f.assignments.routes(chatId))!;
      return f.assignments.lease(route!, 'admit', request);
    };
    f.group.managementMode = 'OBSERVE';
    expect(await claim()).toBeNull();
    f.delegate = true;
    const stale = new OperationalAssignments(f.db as unknown as PrismaClient, servingBinding, undefined, 'old');
    expect(await stale.canApprove('unit', chatId)).toBe(false);
    expect(await f.assignments.canApprove('unit', chatId)).toBe(true);
    expect(await f.assignments.canApprove('other', chatId)).toBe(false);
    f.delegate = false;
    f.group.managementMode = 'MANAGE';
    const cap = f.group.capabilitySnapshots[0]!;
    cap.canApproveMembers = false;
    expect(await claim()).toBeNull();
    cap.canApproveMembers = true;
    const [route] = (await f.assignments.routes(chatId))!;
    const lease = await f.assignments.lease(route!, 'admit', request);
    expect(lease).not.toBeNull();
    cap.canApproveMembers = false;
    expect(await f.assignments.begin(route!, lease!)).toBe(false);
  });
  it('records owed work before choosing a sender even when no bot is ready', async () => {
    const fixture = setup();
    fixture.ready = false;
    const run = vi.fn();
    await expect(fixture.assignments.command(chatId, pluginId, 'work', run, intent)).resolves.toBe(true);
    expect(fixture.db.operationalWork.createMany).toHaveBeenCalledExactlyOnceWith({ skipDuplicates: true, data: [{
      assignmentId: 'duty', workKey: 'work', observedBindingId: servingBinding, observedRevision: 7, observedUnitId: 'unit',
      recoveryJson: intent, expiresAt: expect.any(Date), localReplayOnly: false
    }] });
    expect(fixture.db.operationalWork.updateMany).not.toHaveBeenCalled();
    expect(run).not.toHaveBeenCalled();
  });

  it('runs matching unstarted work behind the new binding fence and retires its recovery payload', async () => {
    const fixture = setup();
    const run = vi.fn(async () => undefined);
    const prepare = vi.fn(async () => run);
    await fixture.assignments.recover(prepare);
    expect(prepare).toHaveBeenCalledWith(intent, fixture.work, expect.objectContaining({ unitId: 'unit', botProfileId: 'profile' }));
    expect(run).toHaveBeenCalledOnce();
    expect(fixture.db.operationalWork.updateMany).toHaveBeenCalledWith(expect.objectContaining({
      where: expect.objectContaining({ id: fixture.work.id, actorId: servingBinding, fence: 3, revision: 7, state: 'LEASED' }),
      data: { state: 'EXECUTING', leaseUntil: null }
    }));
    expect(fixture.db.operationalWork.updateMany).toHaveBeenLastCalledWith({
      where: { id: fixture.work.id, actorId: servingBinding, fence: 3, state: { in: ['EXECUTING', 'UNCERTAIN'] } },
      data: { state: 'DONE', recoveryJson: Prisma.DbNull }
    });
  });

  it('records uncertainty when an admitted operation has ambiguous effects', async () => {
    const fixture = setup();
    await expect(fixture.assignments.recover(async () => async () => { throw new Error('receipt lost'); })).rejects.toThrow('receipt lost');
    expect(fixture.db.operationalWork.updateMany).toHaveBeenLastCalledWith({
      where: { id: fixture.work.id, actorId: servingBinding, fence: 3, state: 'EXECUTING' },
      data: { state: 'UNCERTAIN', recoveryJson: Prisma.DbNull }
    });
    expect(fixture.db.operationalWork.findMany.mock.calls[2]?.[0]).toMatchObject({
      where: { AND: expect.arrayContaining([{ OR: [{ state: 'WAITING' }, { state: 'LEASED', leaseUntil: { lte: expect.any(Date) } }] }]) }
    });
  });

  it.each(['revision', 'scope', 'job-origin'] as const)('leaves work untouched when %s changed', async constraint => {
    const fixture = setup();
    if (constraint === 'revision') fixture.work.observedRevision = 6;
    if (constraint === 'scope') fixture.work.observedUnitId = 'other-unit';
    if (constraint === 'job-origin') fixture.work.recoveryJson = { kind: 'job', jobId: 'job', queuedAt: +now, pluginId };
    const prepare = vi.fn();
    await fixture.assignments.recover(prepare);
    expect(prepare).not.toHaveBeenCalled();
    expect(fixture.db.operationalWork.updateMany).not.toHaveBeenCalled();
  });

  it('prefers earlier completion for a portable job even when both accounts can start now', async () => {
    const f = setup();
    const assist = vi.fn();
    const assignments = new OperationalAssignments(f.db as unknown as PrismaClient, servingBinding,
      async (account, _lane, calls, at) => ({ startAt: at, doneAt: at + (account === 'account' ? 10000 : 1000) * (calls - 1), queued: 0 }),
      undefined, assist);
    const [route] = (await assignments.routes(chatId))!;
    route!.candidates[0]!.profileId = 'profile';
    route!.candidates.push({ ...route!.candidates[0]!, bindingId: observedBinding, accountId: 'peer', preferred: false });
    const input = { kind: 'job' as const, jobId: 'job', queuedAt: +now, pluginId, assistance: { transferable: true, calls: 5 } };
    expect((await assignments.claim(route!, 'step', { input })).reason).toBe('other_responder');
    expect(assist).toHaveBeenCalledWith(route, 'step');
    expect(f.db.operationalWork.updateMany).not.toHaveBeenCalled();
    input.assistance.transferable = false;
    expect((await assignments.claim(route!, 'pinned', { input })).reason).toBe('acquired');
  });

  it('recovers explicitly transferable job steps on an eligible peer', async () => {
    const f = setup();
    f.work.recoveryJson = { kind: 'job', jobId: 'job', queuedAt: +now, pluginId, assistance: { transferable: true } };
    const run = vi.fn(async () => {});
    await f.assignments.recover(async () => run);
    expect(run).toHaveBeenCalledOnce();
  });

  it('uses assignments even with the retired profile switch set to false', async () => {
    const fixture = setup();
    fixture.v2 = false;
    const run = vi.fn();
    await expect(fixture.assignments.command(chatId, pluginId, 'work', run, intent)).resolves.toBe(true);
    expect(run).toHaveBeenCalledOnce();
    await fixture.assignments.recover(vi.fn());
    expect(fixture.db.operationalWork.createMany).toHaveBeenCalled();
    expect(fixture.db.operationalWork.findMany).toHaveBeenCalled();
  });
});

describe('archive-backed duty inputs', () => {
  const message: NormalizedMessage = { id: 'message', chatId, authorWid: '456@lid', senderWid: '456@lid',
    body: '/help', fromMe: false, timestamp: now, type: 'chat', context: 'group', hasMedia: false, links: [], mentions: [],
    privacy: { viewOnce: false, disappearing: false } };

  it('requires ordinary group text whose privacy attributes are known', () => {
    expect(operationalArchiveReference(message, now)).toMatchObject({ messageId: message.id, bodyHash: expect.any(String) });
    expect(operationalArchiveReference({ ...message, privacy: { viewOnce: false } }, now)).toBeUndefined();
    expect(operationalArchiveReference({ ...message, privacy: { viewOnce: false, disappearing: true } }, now)).toBeUndefined();
    expect(operationalArchiveReference({ ...message, context: 'private' }, now)).toBeUndefined();
  });

  it('recovers the original from the archive and respects redaction and edits', async () => {
    const original = {
      chatId, waMsgId: message.id, timestamp: message.timestamp, authorWid: message.authorWid, archiveDisposition: 'user_content',
      archiveViewOnce: false, archiveDisappearing: false, fromMe: false, hasMedia: false, reply: null, messageType: 'chat',
      searchDocument: { bodyText: message.body, expiresAt: null, redactedAt: null }
    };
    const findUnique = vi.fn()
      .mockResolvedValueOnce(original)
      .mockResolvedValueOnce({ ...original, searchDocument: { ...original.searchDocument, bodyText: 'edited' } })
      .mockResolvedValueOnce({ ...original, searchDocument: { ...original.searchDocument, redactedAt: new Date() } });
    const db = { waMessage: { findUnique } } as unknown as PrismaClient;
    const work = { kind: 'message' as const, pluginId, ...operationalArchiveReference(message, now)! };
    await expect(readOperationalArchive(db, observedBinding, chatId, work)).resolves.toEqual(message);
    await expect(readOperationalArchive(db, observedBinding, chatId, work)).resolves.toBeUndefined();
    await expect(readOperationalArchive(db, observedBinding, chatId, work)).resolves.toBeUndefined();
  });
});

function setup() {
  const assignment: OperationalAssignment = { id: 'duty', targetKind: 'group', targetId: chatId, profileId: 'profile',
    routeKind: 'crew', routeId: 'crew', revision: 7, active: true, createdAt: now, updatedAt: now };
  const work: OperationalWork & { assignment: OperationalAssignment } = { id: 'owed-work', assignmentId: assignment.id,
    assignment, workKey: 'work', state: 'WAITING', actorId: null, fence: 2, revision: null, leaseUntil: null,
    observedBindingId: observedBinding, observedRevision: 7, observedUnitId: 'unit',
    recoveryJson: intent, localReplayOnly: false, expiresAt: new Date(+now + 30 * 60_000), createdAt: now, updatedAt: now };
  let ready = true;
  let delegate = false;
  let mode = true;
  const group = { id: 'group', runtimeBindingId: servingBinding, standsAside: false, managementMode: 'MANAGE',
    communityMetadata: null,
    capabilitySnapshots: [{ canApproveMembers: true, botIsMember: true, botIsAdmin: true, canSend: true }], coverage: [{ botProfileId: 'profile', directlyAttached: true }] };
  const db = {
    $transaction: vi.fn(async (fn: (tx: PrismaClient) => unknown) => fn(db as unknown as PrismaClient)),
    $executeRaw: vi.fn(), $queryRaw: vi.fn(async () => [assignment]),
    crewRoster: { findUnique: vi.fn(async ({ where }: { where: { key: string } }) => ({
      valueJson: where.key === 'platform.profiles.v2' ? { enabled: mode }
        : { crews: [{ id: 'crew', employerBindingId: observedBinding,
          ...(delegate ? { sharedData: { since: now.toISOString(), by: 'operator', admissionReceipt: 'cutover', admissions: { unit: [servingBinding] } } } : {}), workers: [{ bindingId: servingBinding, duties: [] }] }] }
    })) },
    groupRegistry: { findMany: vi.fn(async () => [{ ...group, binding: { whatsAppAccountId: 'account', desiredRunning: ready, account: { retiredAt: null, restrictions: [] },
      whatsAppSession: { state: ready ? 'READY' : 'DISCONNECTED' } } }]), findFirst: vi.fn(async () => group) },
    bot: { findMany: async () => [{ id: 'b', account: { runtimeBinding: { id: servingBinding } } }] },
    unitAuthority: { findUnique: async () => ({ unitId: 'unit', crewId: 'crew', defaultProfileId: 'profile', specialists: [] }) },
    unitChat: { findUnique: vi.fn(async () => ({ unitId: 'unit' })) },
    dismantledChat: { findUnique: vi.fn(async () => null) },
    operationalAssignment: { findMany: vi.fn(async () => [assignment]) },
    operationalWork: {
      findMany: vi.fn(async (query: { where: { expiresAt?: { gt?: Date } } }) => query.where.expiresAt?.gt ? [work] : []),
      createMany: vi.fn(async () => ({ count: 1 })),
      updateMany: vi.fn(async () => ({ count: 1 })),
      findUniqueOrThrow: vi.fn(async () => ({ id: work.id, fence: 3 }))
    },
    pluginInstance: { findMany: vi.fn(async () => [{ botProfileId: 'profile' }]), findUnique: vi.fn(async () => ({ enabled: true })) }
  };
  return { db, work, group, assignments: new OperationalAssignments(db as unknown as PrismaClient, servingBinding, undefined, 'cutover'),
    set delegate(value: boolean) { delegate = value; }, set ready(value: boolean) { ready = value; }, set v2(value: boolean) { mode = value; } };
}
