import { describe, expect, it, vi } from 'vitest';
import { CREWS_SETTING_KEY, CrewRegistry, crewRoleOf, crewWorkersOf, parseCrewDocument } from '../src/platform/governance/crews/crewRegistry';

const MAG = 'bot-wa-mag';
const GIZ = 'bot-wa-giz';
const TB1 = 'bot-wa-tb1';

function fakeDb(input: {
  scopesByAccount?: Record<string, Array<{ id: string; name: string; kind?: string }>>;
  groups?: Array<{ runtimeBindingId: string; chatId: string; displayName: string; enrollmentStatus?: string; managementMode?: string;
    participantsSyncedAt?: Date | null; snapshot?: { botIsMember: boolean; botIsAdmin: boolean; botIsSuperAdmin?: boolean; checkedAt: Date } }>;
  roster?: Array<{ groupId: string; sourceKind: string }>;
  drift?: Record<string, string[]>;
  crewOutbox?: Array<{ runtimeBindingId: string; status: string; _count: { _all: number } }>;
  expired?: number;
} = {}) {
  const settings = new Map<string, unknown>();
  for (const [binding, keys] of Object.entries(input.drift ?? {})) settings.set(`runtime.bindingConfigDrift.${binding}`, { keys, detectedAt: 'x' });
  const bindings = [MAG, GIZ, TB1].map((id) => ({ id, whatsAppAccountId: `acct-${id}`, displayName: id, desiredRunning: id !== TB1,
    lastReadyAt: new Date('2026-11-30T19:00:00Z'), account: { displayName: id.toUpperCase(), phoneNumber: null, identityId: `identity-${id}` } }));
  const botSetting = {
    findUnique: vi.fn(async ({ where }: { where: { key: string } }) => (settings.has(where.key) ? { key: where.key, valueJson: settings.get(where.key) } : null)),
    upsert: vi.fn(async ({ where, create, update }: { where: { key: string }; create: { valueJson: unknown }; update: { valueJson: unknown } }) => {
      settings.set(where.key, settings.has(where.key) ? update.valueJson : create.valueJson);
      return {};
    })
  };
  const db = {
    botSetting,
    $executeRaw: vi.fn(async () => 0),
    runtimeBinding: {
      findMany: vi.fn(async () => bindings),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => bindings.find((binding) => binding.id === where.id) ?? null)
    },
    scope: { findMany: vi.fn(async ({ where }: { where: { whatsAppAccountId: string } }) => input.scopesByAccount?.[where.whatsAppAccountId] ?? []) },
    groupRegistry: {
      findMany: vi.fn(async ({ where }: { where: { runtimeBindingId: string; enrollmentStatus?: string } }) =>
        (input.groups ?? []).filter((group) => group.runtimeBindingId === where.runtimeBindingId
          && (!where.enrollmentStatus || (group.enrollmentStatus ?? 'ENROLLED') === where.enrollmentStatus)
          && (!where.enrollmentStatus || ['MANAGE', 'ASSIST'].includes(group.managementMode ?? 'MANAGE')))
          .map((group) => ({ id: `${group.runtimeBindingId}:${group.chatId}`, chatId: group.chatId, displayName: group.displayName,
            participantsSyncedAt: group.participantsSyncedAt ?? null, capabilitySnapshots: group.snapshot ? [group.snapshot] : [] })))
    },
    identityAccessRecord: { findMany: vi.fn(async () => (input.roster ?? []).map((record) => ({ ...record, lastSeenAt: new Date('2026-11-30T19:05:00Z') }))) },
    outboxMessage: { groupBy: vi.fn(async () => input.crewOutbox ?? []) },
    auditLog: { count: vi.fn(async () => input.expired ?? 0) },
    $transaction: vi.fn()
  };
  db.$transaction.mockImplementation(async (fn: (tx: unknown) => unknown) => fn(db));
  return { db, settings };
}

const actor = 'operator-console:test';

describe('CrewRegistry', () => {
  it('creates a crew, adds a standby worker and audits each change', async () => {
    const { db, settings } = fakeDb();
    const audit = { record: vi.fn(async () => undefined) };
    const crews = new CrewRegistry(db as never, audit);
    const { crewId } = await crews.create({ employerBindingId: MAG, actor });
    await crews.addWorker({ crewId, workerBindingId: GIZ, actor });

    const document = parseCrewDocument(settings.get(CREWS_SETTING_KEY));
    expect(document.crews).toHaveLength(1);
    expect(document.crews[0]).toMatchObject({ employerBindingId: MAG, workers: [{ bindingId: GIZ, duties: ['standby'], addedBy: actor }] });
    expect(crewRoleOf(document, GIZ)?.role).toBe('worker');
    expect(audit.record.mock.calls.map(([call]) => (call as { action: string }).action)).toEqual(['runtime.crew.created', 'runtime.crew.worker_added']);
  });

  it('keeps a bot in at most one crew', async () => {
    const { db } = fakeDb();
    const crews = new CrewRegistry(db as never, { record: vi.fn(async () => undefined) });
    const { crewId } = await crews.create({ employerBindingId: MAG, actor });
    await crews.addWorker({ crewId, workerBindingId: GIZ, actor });
    await expect(crews.create({ employerBindingId: GIZ, actor })).rejects.toThrow('already the worker of a crew');
    await expect(crews.addWorker({ crewId, workerBindingId: MAG, actor })).rejects.toThrow('already the employer of a crew');
    await expect(crews.addWorker({ crewId, workerBindingId: 'bot-unknown', actor })).rejects.toThrow('Unknown bot account');
    await expect(crews.remove({ crewId, reason: 'x', actor })).rejects.toThrow('Remove the crew\'s workers first');
  });

  it('makes a worker the employer only after the communities moved to it', async () => {
    const scopesByAccount: Record<string, Array<{ id: string; name: string }>> = { [`acct-${GIZ}`]: [{ id: 's1', name: 'Topo & Maré' }] };
    const { db, settings } = fakeDb({ scopesByAccount });
    const crews = new CrewRegistry(db as never, { record: vi.fn(async () => undefined) });
    const { crewId } = await crews.create({ employerBindingId: GIZ, actor });
    await crews.addWorker({ crewId, workerBindingId: MAG, actor });

    await expect(crews.swapEmployer({ crewId, workerBindingId: MAG, reason: 'MAG is back', actor })).rejects.toThrow('Topo & Maré');
    scopesByAccount[`acct-${GIZ}`] = [];
    await crews.swapEmployer({ crewId, workerBindingId: MAG, reason: 'MAG is back', actor });
    const crew = parseCrewDocument(settings.get(CREWS_SETTING_KEY)).crews[0]!;
    expect(crew.employerBindingId).toBe(MAG);
    expect(crew.workers).toMatchObject([{ bindingId: GIZ, duties: ['standby'] }]);
  });

  it('reads readiness from the employer\'s roster first, the worker\'s snapshot second, and says when it does not know', async () => {
    const at = new Date('2026-11-30T19:10:00Z');
    const synced = new Date('2026-11-30T19:05:00Z');
    const { db } = fakeDb({
      groups: [
        { runtimeBindingId: MAG, chatId: 'a@g.us', displayName: 'Principal', participantsSyncedAt: synced },
        { runtimeBindingId: MAG, chatId: 'b@g.us', displayName: 'Eventos', participantsSyncedAt: synced },
        { runtimeBindingId: MAG, chatId: 'c@g.us', displayName: 'Observed', managementMode: 'OBSERVE' },
        { runtimeBindingId: MAG, chatId: 'd@g.us', displayName: 'Never synced' },
        { runtimeBindingId: MAG, chatId: 'e@g.us', displayName: 'Synced, worker absent', participantsSyncedAt: synced },
        { runtimeBindingId: MAG, chatId: 'f@g.us', displayName: 'Worker snapshot only' },
        { runtimeBindingId: GIZ, chatId: 'f@g.us', displayName: 'Worker snapshot only', snapshot: { botIsMember: true, botIsAdmin: true, checkedAt: at } }
      ],
      roster: [
        { groupId: `${MAG}:a@g.us`, sourceKind: 'MANAGED_GROUP_ADMIN' },
        { groupId: `${MAG}:b@g.us`, sourceKind: 'MANAGED_GROUP_MEMBER' }
      ],
      drift: { [GIZ]: ['TOPOMARE_MFA_WHATSAPP_ENABLED'] }
    });
    const readiness = await new CrewRegistry(db as never, { record: vi.fn(async () => undefined) }).readiness(MAG, GIZ);
    expect(readiness.groups).toMatchObject({ total: 5, member: 3, admin: 2, unknown: 1 });
    expect(readiness.groups.gaps.map((gap) => [gap.chatId, gap.state, gap.member, gap.admin])).toEqual([
      ['b@g.us', 'known', true, false],
      ['d@g.us', 'unknown', false, false],
      ['e@g.us', 'known', false, false]
    ]);
    expect(readiness.configDrift).toEqual(['TOPOMARE_MFA_WHATSAPP_ENABLED']);
    expect(readiness.ready).toBe(false);
    expect(readiness.running).toBe(true);
  });

  it('lists an employer\'s workers for plugins, with whether each is running, and nothing for others', async () => {
    const { db } = fakeDb();
    const crews = new CrewRegistry(db as never, { record: vi.fn(async () => undefined) });
    const { crewId } = await crews.create({ employerBindingId: GIZ, actor });
    await crews.addWorker({ crewId, workerBindingId: TB1, actor });
    await crews.addWorker({ crewId, workerBindingId: MAG, actor });
    const sessions: Record<string, string> = { [TB1]: 'READY', [MAG]: 'READY' };
    db.runtimeBinding.findMany.mockImplementation((async ({ where }: { where: { id: { in: string[] } } }) => where.id.in.map((id) => ({
      id, desiredRunning: id !== TB1, displayName: id, whatsAppSession: { state: sessions[id] },
      account: { identityId: `identity-${id}`, wid: id === MAG ? null : `${id}@s.whatsapp.net`, displayName: id.toUpperCase() }
    }))) as never);
    expect(await crewWorkersOf(db as never, GIZ)).toEqual([
      { runtimeBindingId: TB1, identityId: `identity-${TB1}`, wid: `${TB1}@s.whatsapp.net`, displayName: TB1.toUpperCase(), running: false }
    ]);
    expect(await crewWorkersOf(db as never, TB1)).toEqual([]);
    expect(await crewWorkersOf(db as never, 'bot-none')).toEqual([]);
  });

  it('shows the employer\'s communities, the login-code sender and what each worker sent in the last 24 h', async () => {
    const { db } = fakeDb({
      scopesByAccount: { [`acct-${GIZ}`]: [{ id: 's1', name: 'Topo & Maré', kind: 'GROUP_BUNDLE' }] },
      crewOutbox: [
        { runtimeBindingId: TB1, status: 'SENT', _count: { _all: 3 } },
        { runtimeBindingId: TB1, status: 'PENDING', _count: { _all: 1 } },
        { runtimeBindingId: TB1, status: 'FAILED', _count: { _all: 2 } }
      ],
      expired: 4
    });
    const crews = new CrewRegistry(db as never, { record: vi.fn(async () => undefined) });
    const { crewId } = await crews.create({ employerBindingId: GIZ, actor });
    await crews.addWorker({ crewId, workerBindingId: TB1, actor });
    db.runtimeBinding.findMany.mockImplementation((async () => [MAG, GIZ, TB1].map((id) => ({ id, whatsAppAccountId: `acct-${id}`, displayName: id,
      desiredRunning: id !== TB1, lastReadyAt: null, account: { displayName: id.toUpperCase(), phoneNumber: null },
      whatsAppSession: { state: id === MAG ? 'DISCONNECTED' : 'READY' },
      config: { configJson: id === GIZ
        ? { ACCOUNT_RUNTIME_HOST_PORT: '3220', TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '/run/secrets/mfa-bearer' }
        : { ACCOUNT_RUNTIME_HOST_PORT: '3220', TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '' } } }))) as never);
    const overview = await crews.overview();
    const crew = overview.crews[0]!;
    expect(crew.communities).toEqual([{ id: 's1', name: 'Topo & Maré', kind: 'GROUP_BUNDLE' }]);
    expect(crew.employer).toMatchObject({ id: GIZ, linked: true, sendsLoginCodes: true });
    expect(crew.activity).toMatchObject({ expiredToGroup: 4, workers: [{ bindingId: TB1, sent: 3, waiting: 1, backWithEmployer: 2 }] });
    expect(crew.workers[0]).toMatchObject({ bindingId: TB1, ownsCommunities: 0, binding: { linked: true, sendsLoginCodes: false } });
    expect(overview.available.map((binding) => [binding.id, binding.linked])).toEqual([[MAG, false]]);
  });

  it('ignores malformed stored crews', () => {
    expect(parseCrewDocument({ crews: [null, { id: 'c' }, { id: 'c2', employerBindingId: MAG, workers: [{ bindingId: GIZ, duties: ['standby', 'bogus'] }] }] }))
      .toMatchObject({ crews: [{ id: 'c2', workers: [{ bindingId: GIZ, duties: ['standby'] }] }] });
  });
});
