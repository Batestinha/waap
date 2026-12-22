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
    crewRoster: botSetting,
    botSetting,
    $executeRaw: vi.fn(async () => 0),
    runtimeBinding: {
      findMany: vi.fn(async () => bindings),
      findUnique: vi.fn(async ({ where }: { where: { id: string } }) => bindings.find((binding) => binding.id === where.id) ?? null)
    },
    unit: { findMany: vi.fn(async ({ where }: { where: { whatsAppAccountId: string } }) => input.scopesByAccount?.[where.whatsAppAccountId] ?? []) },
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
  it('keeps a custom name when membership changes', async () => {
    const { db, settings } = fakeDb();
    const audit = { record: vi.fn(async () => undefined) };
    const crews = new CrewRegistry(db as never, audit);
    const { crewId } = await crews.create({ employerBindingId: MAG, name: 'Initial crew', actor });
    await crews.rename({ crewId, name: '  Weekend crew  ', actor });
    await crews.addWorker({ crewId, workerBindingId: GIZ, actor });
    expect(parseCrewDocument(settings.get(CREWS_SETTING_KEY)).crews[0]).toMatchObject({
      id: crewId, name: 'Weekend crew', employerBindingId: MAG, workers: [{ bindingId: GIZ }]
    });
    await expect(crews.rename({ crewId, name: '  ', actor })).rejects.toThrow();
  });

  it('compares the ordered roster inside the removal transaction before promotion or dissolution', async () => {
    const { db, settings } = fakeDb();
    const audit = { record: vi.fn(async () => undefined) };
    const crews = new CrewRegistry(db as never, audit);
    const { crewId } = await crews.create({ employerBindingId: MAG, actor });
    await crews.addWorker({ crewId, workerBindingId: GIZ, actor });
    await crews.addWorker({ crewId, workerBindingId: TB1, actor });
    const remove = (workerBindingId: string, expectedRoster: string[]) =>
      crews.removeWorker({ crewId, workerBindingId, expectedRoster, reason: 'Reviewed change', actor });
    const before = JSON.stringify(settings.get(CREWS_SETTING_KEY));
    for (const stale of [[MAG, TB1, GIZ], [MAG, GIZ], [TB1, MAG, GIZ], [MAG]]) {
      await expect(remove(MAG, stale)).rejects.toMatchObject({statusCode:409});
    }
    expect(JSON.stringify(settings.get(CREWS_SETTING_KEY))).toEqual(before);
    expect(audit.record).toHaveBeenCalledTimes(3);
    await remove(MAG, [MAG, GIZ, TB1]);
    expect(parseCrewDocument(settings.get(CREWS_SETTING_KEY)).crews[0]?.employerBindingId).toBe(GIZ);
    await remove(TB1, [GIZ, TB1]);
    await remove(GIZ, [GIZ]);
    expect(parseCrewDocument(settings.get(CREWS_SETTING_KEY)).crews).toEqual([]);
  });

  it('creates a crew, adds a standby worker and audits each change', async () => {
    const { db, settings } = fakeDb();
    const audit = { record: vi.fn(async (_input: { action: string }) => undefined) };
    const crews = new CrewRegistry(db as never, audit);
    const { crewId } = await crews.create({ employerBindingId: MAG, actor });
    await crews.addWorker({ crewId, workerBindingId: GIZ, actor });

    const document = parseCrewDocument(settings.get(CREWS_SETTING_KEY));
    expect(document.crews).toHaveLength(1);
    expect(document.crews[0]).toMatchObject({ employerBindingId: MAG, workers: [{ bindingId: GIZ, duties: ['standby'], addedBy: actor }] });
    expect(crewRoleOf(document, GIZ)?.role).toBe('worker');
    expect(audit.record.mock.calls.map(([call]) => (call as { action: string }).action)).toEqual(['runtime.crew.created', 'runtime.crew.worker_added']);
  });

  it('allows multiple crews but rejects duplicate membership', async () => {
    const { db } = fakeDb();
    const crews = new CrewRegistry(db as never, { record: vi.fn(async (_input: { action: string }) => undefined) });
    const { crewId } = await crews.create({ employerBindingId: MAG, actor });
    await crews.addWorker({ crewId, workerBindingId: GIZ, actor });
    await expect(crews.create({ employerBindingId: GIZ, actor })).resolves.toHaveProperty('crewId');
    await expect(crews.addWorker({ crewId, workerBindingId: MAG, actor })).rejects.toThrow('already the employer of a crew');
    await expect(crews.addWorker({ crewId, workerBindingId: 'bot-unknown', actor })).rejects.toThrow('Unknown bot account');
    await expect(crews.remove({ crewId, reason: 'x', actor })).rejects.toThrow('Remove the crew\'s workers first');
  });

  it('makes a worker the employer only after the communities moved to it', async () => {
    const scopesByAccount: Record<string, Array<{ id: string; name: string }>> = { [`acct-${GIZ}`]: [{ id: 's1', name: 'Topo & Maré' }] };
    const { db, settings } = fakeDb({ scopesByAccount });
    const crews = new CrewRegistry(db as never, { record: vi.fn(async (_input: { action: string }) => undefined) });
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
    const readiness = await new CrewRegistry(db as never, { record: vi.fn(async (_input: { action: string }) => undefined) }).readiness(MAG, GIZ);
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
    const crews = new CrewRegistry(db as never, { record: vi.fn(async (_input: { action: string }) => undefined) });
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
    const crews = new CrewRegistry(db as never, { record: vi.fn(async (_input: { action: string }) => undefined) });
    const { crewId } = await crews.create({ employerBindingId: GIZ, actor });
    await crews.addWorker({ crewId, workerBindingId: TB1, actor });
    db.runtimeBinding.findMany.mockImplementation((async () => [MAG, GIZ, TB1].map((id) => ({ id, whatsAppAccountId: `acct-${id}`, displayName: id,
      desiredRunning: id !== TB1, lastReadyAt: null, account: { displayName: id.toUpperCase(), phoneNumber: null },
      whatsAppSession: { state: id === MAG ? 'DISCONNECTED' : 'READY' },
    }))) as never);
    const overview = await crews.overview();
    const crew = overview.crews[0]!;
    expect(crew.communities).toEqual([{ id: 's1', name: 'Topo & Maré', kind: 'GROUP_BUNDLE' }]);
    expect(crew.employer).toMatchObject({ id: GIZ, linked: true });
    expect(crew.activity).toMatchObject({ expiredToGroup: 4, workers: [{ bindingId: TB1, sent: 3, waiting: 1, backWithEmployer: 2 }] });
    expect(crew.workers[0]).toMatchObject({ bindingId: TB1, ownsCommunities: 0, binding: { linked: true } });
    expect(overview.available.map((binding) => [binding.id, binding.linked])).toEqual([[MAG, false]]);
  });

  it('ignores malformed stored crews', () => {
    expect(parseCrewDocument({ crews: [null, { id: 'c' }, { id: 'c2', employerBindingId: MAG, workers: [{ bindingId: GIZ, duties: ['standby', 'bogus'] }] }] }))
      .toMatchObject({ crews: [{ id: 'c2', workers: [{ bindingId: GIZ, duties: ['standby'] }] }] });
  });
});

describe('crew roles behind the crew relay', () => {
  const NOW = Date.parse('2026-12-07T20:00:00.000Z');
  const iso = (agoMs: number) => new Date(NOW - agoMs).toISOString();

  /** The registry's fake database, plus what the relay view and the drain action read and write. */
  function relayDb() {
    const { db, settings } = fakeDb();
    const activations = new Map<string, { consumerKey: string; processInstanceId: string; state: string; targetRevision: number; heartbeatAt: Date }>();
    const extended = Object.assign(db, {
      botSetting: Object.assign(db.botSetting, {
        findMany: vi.fn(async ({ where }: { where: { key: { in: string[] } } }) =>
          where.key.in.filter((key) => settings.has(key)).map((key) => ({ key, valueJson: settings.get(key) }))),
        deleteMany: vi.fn(async ({ where }: { where: { key: string } }) => ({ count: settings.delete(where.key) ? 1 : 0 }))
      }),
      pluginRuntimeActivation: {
        findMany: vi.fn(async ({ where }: { where: { consumerKey: { in: string[] } } }) =>
          where.consumerKey.in.flatMap((key) => (activations.has(key) ? [activations.get(key)!] : [])))
      }
    });
    const running = (id: string, ready: boolean, readyForMs = 60_000, extra: Record<string, unknown> = {}) => {
      activations.set(`account-runtime:${id}`, { consumerKey: `account-runtime:${id}`, processInstanceId: `${id}-p`, state: 'ACTIVE', targetRevision: 3, heartbeatAt: new Date(NOW - 5_000) });
      settings.set(`runtime.crewRoleReadiness.v1.${id}`, { processInstanceId: `${id}-p`, roles: ['login-codes'], ready: ready ? ['login-codes'] : [], since: iso(readyForMs), ...extra });
    };
    return { db: extended, settings, running };
  }

  async function crewOf(db: unknown) {
    const crews = new CrewRegistry(db as never, { record: vi.fn(async (_input: { action: string }) => undefined) }, () => new Date(NOW));
    const { crewId } = await crews.create({ employerBindingId: MAG, actor });
    await crews.addWorker({ crewId, workerBindingId: GIZ, actor });
    return crews;
  }

  it('shows each crew bot\'s state for the role and who the relay should be sending from', async () => {
    const { db, running } = relayDb();
    const crews = await crewOf(db);
    running(MAG, true, 60_000, { relayCheckedAt: iso(20_000), relayedAt: iso(40_000) });
    running(GIZ, true);
    let relay = (await crews.overview()).crews[0]!.relay;
    expect(relay).toEqual([{ role: 'login-codes', members: [
      expect.objectContaining({ bindingId: MAG, standing: 'employer', running: true, ready: true, expectedSender: true, drained: null,
        relayCheckedAt: iso(20_000), relayedAt: iso(40_000) }),
      expect.objectContaining({ bindingId: GIZ, standing: 'standby', ready: true, expectedSender: false, relayCheckedAt: null })
    ] }]);
    // The employer is back but not ready for 30 s yet: the relay keeps the standby until then.
    running(MAG, true, 10_000);
    relay = (await crews.overview()).crews[0]!.relay;
    expect(relay[0]!.members.map((member) => [member.bindingId, member.expectedSender])).toEqual([[MAG, false], [GIZ, true]]);
    running(GIZ, false);
    relay = (await crews.overview()).crews[0]!.relay;
    expect(relay[0]!.members.map((member) => [member.bindingId, member.expectedSender])).toEqual([[MAG, true], [GIZ, false]]);
  });

  it('takes a crew bot out of a role by hand and puts it back, audited, and shows it taken out', async () => {
    const { db, settings, running } = relayDb();
    const audit = { record: vi.fn(async (_input: { action: string }) => undefined) };
    const crews = new CrewRegistry(db as never, audit, () => new Date(NOW));
    const { crewId } = await crews.create({ employerBindingId: MAG, actor });
    await crews.addWorker({ crewId, workerBindingId: GIZ, actor });
    running(MAG, true);
    running(GIZ, true);
    await crews.setRoleDrain({ bindingId: MAG, role: 'login-codes', drained: true, reason: 'maintenance', actor });
    expect(settings.get(`runtime.crewRoleDrain.v1.${MAG}`)).toEqual({ roles: ['login-codes'], at: new Date(NOW).toISOString(), by: actor, reason: 'maintenance' });
    const members = (await crews.overview()).crews[0]!.relay[0]!.members;
    expect(members[0]).toMatchObject({ bindingId: MAG, ready: false, expectedSender: false, drained: { reason: 'maintenance' } });
    expect(members[1]).toMatchObject({ bindingId: GIZ, expectedSender: true });
    await crews.setRoleDrain({ bindingId: MAG, role: 'login-codes', drained: false, reason: 'done', actor });
    expect(settings.has(`runtime.crewRoleDrain.v1.${MAG}`)).toBe(false);
    expect(audit.record.mock.calls.map(([call]) => (call as { action: string }).action).slice(-2))
      .toEqual(['runtime.crew.role_drained', 'runtime.crew.role_restored']);
    expect(audit.record).toHaveBeenLastCalledWith(expect.objectContaining({
      targetJson: { bindingId: MAG, crewId, role: 'login-codes' }, metadataJson: { actor, reason: 'done' }
    }));
  });

  it('only takes a crew employer or standby out of a crew role', async () => {
    const { db } = relayDb();
    const crews = await crewOf(db);
    await expect(crews.setRoleDrain({ bindingId: TB1, role: 'login-codes', drained: true, reason: 'x', actor }))
      .rejects.toThrow('Only a crew employer or a standby worker serves crew roles.');
    await expect(crews.setRoleDrain({ bindingId: MAG, role: 'Login Codes', drained: true, reason: 'x', actor }))
      .rejects.toThrow('Unknown crew role');
  });
});

// Exercise the command API with an in-memory roster. PostgreSQL coverage lives in unitAuthority.
vi.mock('../src/platform/governance/crews/crewStore', () => ({
  saveRoster: async (tx: { crewRoster: { upsert: (input: unknown) => Promise<void> } }, valueJson: unknown) =>
    tx.crewRoster.upsert({ where: { key: CREWS_SETTING_KEY }, create: { valueJson }, update: { valueJson } })
}));
