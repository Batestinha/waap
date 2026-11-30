import { describe, expect, it, vi } from 'vitest';
import { CREWS_SETTING_KEY, CrewRegistry, crewRoleOf, parseCrewDocument } from '../src/platform/governance/crews/crewRegistry';

const MAG = 'bot-wa-mag';
const GIZ = 'bot-wa-giz';
const TB1 = 'bot-wa-tb1';

function fakeDb(input: {
  scopesByAccount?: Record<string, Array<{ id: string; name: string }>>;
  groups?: Array<{ runtimeBindingId: string; chatId: string; displayName: string; enrollmentStatus?: string; managementMode?: string;
    snapshot?: { botIsMember: boolean; botIsAdmin: boolean; botIsSuperAdmin?: boolean; checkedAt: Date } }>;
  drift?: Record<string, string[]>;
} = {}) {
  const settings = new Map<string, unknown>();
  for (const [binding, keys] of Object.entries(input.drift ?? {})) settings.set(`runtime.bindingConfigDrift.${binding}`, { keys, detectedAt: 'x' });
  const bindings = [MAG, GIZ, TB1].map((id) => ({ id, whatsAppAccountId: `acct-${id}`, displayName: id, desiredRunning: id !== TB1,
    lastReadyAt: new Date('2026-11-30T19:00:00Z'), account: { displayName: id.toUpperCase(), phoneNumber: null } }));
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
          .map((group) => ({ chatId: group.chatId, displayName: group.displayName, capabilitySnapshots: group.snapshot ? [group.snapshot] : [] })))
    },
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

  it('reports a worker ready only when it is a member and admin of every managed group and has no drift', async () => {
    const at = new Date('2026-11-30T19:10:00Z');
    const { db } = fakeDb({
      groups: [
        { runtimeBindingId: MAG, chatId: 'a@g.us', displayName: 'Principal' },
        { runtimeBindingId: MAG, chatId: 'b@g.us', displayName: 'Eventos' },
        { runtimeBindingId: MAG, chatId: 'c@g.us', displayName: 'Observed', managementMode: 'OBSERVE' },
        { runtimeBindingId: GIZ, chatId: 'a@g.us', displayName: 'Principal', snapshot: { botIsMember: true, botIsAdmin: true, checkedAt: at } },
        { runtimeBindingId: GIZ, chatId: 'b@g.us', displayName: 'Eventos', snapshot: { botIsMember: true, botIsAdmin: false, checkedAt: at } }
      ],
      drift: { [GIZ]: ['TOPOMARE_MFA_WHATSAPP_ENABLED'] }
    });
    const readiness = await new CrewRegistry(db as never, { record: vi.fn(async () => undefined) }).readiness(MAG, GIZ);
    expect(readiness.groups).toMatchObject({ total: 2, member: 2, admin: 1, gaps: [{ chatId: 'b@g.us', member: true, admin: false }] });
    expect(readiness.configDrift).toEqual(['TOPOMARE_MFA_WHATSAPP_ENABLED']);
    expect(readiness.ready).toBe(false);
    expect(readiness.running).toBe(true);
  });

  it('ignores malformed stored crews', () => {
    expect(parseCrewDocument({ crews: [null, { id: 'c' }, { id: 'c2', employerBindingId: MAG, workers: [{ bindingId: GIZ, duties: ['standby', 'bogus'] }] }] }))
      .toMatchObject({ crews: [{ id: 'c2', workers: [{ bindingId: GIZ, duties: ['standby'] }] }] });
  });
});
