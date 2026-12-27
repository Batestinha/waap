import { describe, expect, it, vi } from 'vitest';
import { CrewWorkArbiter, crewMessageWorkKey, rankCrewBots } from '../src/platform/governance/crews/crewWork';
import { CREWS_SETTING_KEY, CrewRegistry, parseCrewDocument } from '../src/platform/governance/crews/crewRegistry';

const crewDocument = (extra: Record<string, unknown> = {}) => ({
  version: 1,
  crews: [{ id: 'crew-1', employerBindingId: 'mag', createdAt: '', createdBy: 'op',
    workers: [{ bindingId: 'giz', duties: ['standby'], addedAt: '', addedBy: 'op' }], ...extra }]
});

interface Acting { bindingId: string; accountId: string; plugins: string[] }

function setup(input: { acting: Acting[]; v2?: boolean; document?: unknown; outlook?: Record<string, number> }) {
  const claims = new Map<string, string>();
  const db = {
    unitChat: { findUnique: async () => ({ unitId: 'g' }) },
    unitAuthority: { findUnique: async () => ({ unitId: 'g', crewId: 'crew-1', defaultProfileId: 'p', specialists: [] }) },
    bot: { findMany: async () => input.acting.map(({ bindingId: id }) => ({ id, account: { runtimeBinding: { id } } })) },
    crewRoster: { findUnique: vi.fn(async ({ where }: { where: { key: string } }) =>
      where.key === CREWS_SETTING_KEY ? { valueJson: input.document ?? crewDocument() } : null) },
    groupRegistry: { findMany: vi.fn(async ({ where }: { where: { runtimeBindingId: { in: string[] } } }) => input.acting
      .filter((row) => where.runtimeBindingId.in.includes(row.bindingId))
      .map((row) => ({ runtimeBindingId: row.bindingId, binding: { whatsAppAccountId: row.accountId, account: { restrictions: [], retiredAt: null } }, capabilitySnapshots: [{ botIsMember: true, canSend: true }],
        coverage: [{ botProfileId: 'p', botProfile: { pluginInstances: row.plugins.map((pluginId) => ({ pluginId })) } }] }))) },
    crewWorkClaim: {
      createMany: vi.fn(async ({ data }: { data: Array<{ crewId: string; workKey: string; runtimeBindingId: string }> }) => {
        const key = `${data[0]!.crewId}:${data[0]!.workKey}`;
        if (claims.has(key)) return { count: 0 };
        claims.set(key, data[0]!.runtimeBindingId);
        return { count: 1 };
      }),
      deleteMany: vi.fn(async () => ({ count: 0 }))
    }
  };
  const sleep = vi.fn(async () => undefined);
  const outlook = vi.fn(async (accountId: string) => ({ startAt: 1_000_000 + (input.outlook?.[accountId] ?? 0), doneAt: 0, queued: 0 }));
  const arbiter = (bindingId: string) => new CrewWorkArbiter(db as never, bindingId, {
    now: () => 1_000_000, sleep, paceOutlook: outlook
  });
  return { db, claims, sleep, arbiter };
}

const both = (plugins: string[] = ['events']): Acting[] => [
  { bindingId: 'mag', accountId: 'acc-mag', plugins },
  { bindingId: 'giz', accountId: 'acc-giz', plugins }
];

describe('crew work distribution (synergetic, the only policy)', () => {
  it('ranks by pace with an even, deterministic spread among equally quick bots', () => {
    const members = ['mag', 'giz', 'third'];
    const eligible = new Set(['giz', 'third', 'mag']);
    const startAt = new Map([['mag', 30_000], ['giz', 500], ['third', 1_000]]);
    const ranked = rankCrewBots({ members, eligible, workKey: 'w', startAt, now: 0 });
    expect(ranked[2]).toBe('mag');
    expect(new Set(ranked.slice(0, 2))).toEqual(new Set(['giz', 'third']));
    // Every bot computes the same order for the same work, whatever order it lists the members in.
    expect(rankCrewBots({ members: ['third', 'mag', 'giz'], eligible, workKey: 'w', startAt, now: 0 })).toEqual(ranked);
    const firsts = new Set(Array.from({ length: 40 }, (_, index) =>
      rankCrewBots({ members, eligible: new Set(['giz', 'third']), workKey: `w${index}`, startAt, now: 0 })[0]));
    expect(firsts).toEqual(new Set(['giz', 'third']));
  });

  it('puts preferred bots first and bots that cannot start (no pace answer) last', () => {
    const members = ['mag', 'giz'];
    const eligible = new Set(members);
    expect(rankCrewBots({ members, eligible, workKey: 'w', startAt: new Map([['mag', Infinity], ['giz', 0]]), now: 0 })).toEqual(['giz', 'mag']);
    expect(rankCrewBots({ members, eligible, workKey: 'w', startAt: new Map([['mag', 0], ['giz', 0]]), preferred: new Set(['giz']), now: 0 })[0]).toBe('giz');
    expect(rankCrewBots({ members, eligible, workKey: 'w', startAt: new Map([['mag', 0], ['giz', 0]]), preferred: new Set(['mag']), now: 0 })[0]).toBe('mag');
  });

  it('keys a message by its chat and WhatsApp id, the same for every bot that received it', () => {
    expect(crewMessageWorkKey('command', { chatId: 'g@g.us', id: 'false_g@g.us_3EB0ABC_123@lid' })).toBe('command:g@g.us:3EB0ABC');
    expect(crewMessageWorkKey('command', { chatId: 'g@g.us', id: 'plain-id' })).toBe('command:g@g.us:plain-id');
  });

  it('claims unit work even when only one bot acts', async () => {
    expect(await setup({ acting: both(), v2: false }).arbiter('mag').decide({ chatId: 'g', workKey: 'w' })).toBe('mine');
    expect(await setup({ acting: both(), document: { version: 1, crews: [] } }).arbiter('mag').decide({ chatId: 'g', workKey: 'w' })).toBe('mine');
    expect(await setup({ acting: [both()[0]!] }).arbiter('mag').decide({ chatId: 'g', workKey: 'w' })).toBe('mine');
  });

  it('with equal pace the bot ranked first claims at once and the other, after its turn, leaves it', async () => {
    const { arbiter, sleep, claims } = setup({ acting: both() });
    const first = rankCrewBots({ members: ['mag', 'giz'], eligible: new Set(['mag', 'giz']), workKey: 'w', now: 0 })[0]!;
    const second = first === 'mag' ? 'giz' : 'mag';
    expect(await arbiter(first).decide({ chatId: 'g', workKey: 'w', pluginId: 'events' })).toBe('mine');
    expect(sleep).not.toHaveBeenCalled();
    expect(await arbiter(second).decide({ chatId: 'g', workKey: 'w', pluginId: 'events' })).toBe('theirs');
    expect(sleep).toHaveBeenCalledWith(4_000);
    expect(claims.get('unit:g:w')).toBe(first);
  });

  it('lets the next bot take the work when the first one never claims it', async () => {
    const { arbiter } = setup({ acting: both() });
    expect(await arbiter('giz').decide({ chatId: 'g', workKey: 'w' })).toBe('mine');
  });

  it('leaves a plugin\'s work to the crew bot whose profile enables it', async () => {
    const acting: Acting[] = [{ bindingId: 'mag', accountId: 'acc-mag', plugins: ['events'] }, { bindingId: 'giz', accountId: 'acc-giz', plugins: ['news'] }];
    const { arbiter } = setup({ acting });
    expect(await arbiter('mag').decideMany({ chatId: 'g', items: [{ workKey: 'a', pluginId: 'events' }, { workKey: 'b', pluginId: 'news' }] }))
      .toEqual(['mine', 'theirs']);
    expect(await arbiter('giz').decideMany({ chatId: 'g', items: [{ workKey: 'a', pluginId: 'events' }, { workKey: 'b', pluginId: 'news' }] }))
      .toEqual(['theirs', 'mine']);
  });

  it('the bot that can start soonest goes first, even the employer\'s worker', async () => {
    const { arbiter, sleep } = setup({ acting: both(), outlook: { 'acc-mag': 60_000, 'acc-giz': 0 } });
    expect(await arbiter('giz').decide({ chatId: 'g', workKey: 'w' })).toBe('mine');
    expect(sleep).not.toHaveBeenCalled();
    expect(await arbiter('mag').decide({ chatId: 'g', workKey: 'w' })).toBe('theirs');
    expect(await arbiter('mag').decide({ chatId: 'other', workKey: 'w2' })).toBe('mine');
  });

  it('keeps work a crew bot owns (a quoted conversation of its own) with it, without waiting', async () => {
    const { arbiter, sleep, claims } = setup({ acting: both(), outlook: { 'acc-mag': 60_000, 'acc-giz': 0 } });
    expect(await arbiter('giz').decide({ chatId: 'g', workKey: 'q', ownerBindingId: 'mag' })).toBe('theirs');
    expect(await arbiter('mag').decide({ chatId: 'g', workKey: 'q', ownerBindingId: 'mag' })).toBe('mine');
    expect(sleep).not.toHaveBeenCalled();
    expect(claims.get('unit:g:q')).toBe('mag');
    // An owner that cannot take it (not acting here) leaves the work to be shared as usual.
    const alone = setup({ acting: [both()[1]!, { bindingId: 'third', accountId: 'acc-3', plugins: ['events'] }],
      document: crewDocument({ workers: [{ bindingId: 'giz', duties: [], addedAt: '', addedBy: 'op' }, { bindingId: 'third', duties: [], addedAt: '', addedBy: 'op' }] }) });
    const decisions = await Promise.all(['giz', 'third'].map((id) => alone.arbiter(id).decide({ chatId: 'g', workKey: 'q', ownerBindingId: 'mag' })));
    expect(decisions.filter((decision) => decision === 'mine')).toHaveLength(1);
  });

  it('ignores a legacy crew-order setting: work is shared synergetically', async () => {
    const document = crewDocument({ distribution: 'crewOrder', chatDistribution: { g: 'crewOrder' } });
    const { arbiter } = setup({ acting: both(), document, outlook: { 'acc-mag': 60_000, 'acc-giz': 0 } });
    expect(await arbiter('giz').decide({ chatId: 'g', workKey: 'w' })).toBe('mine');
    expect(await arbiter('mag').decide({ chatId: 'g', workKey: 'w' })).toBe('theirs');
  });
});

describe('legacy crew distribution properties', () => {
  it('reads crews that still carry distribution settings and leaves the settings out', () => {
    const parsed = parseCrewDocument(crewDocument({ distribution: 'synergetic', chatDistribution: { a: 'crewOrder', b: 'chaos' } }));
    expect(parsed.crews[0]).not.toHaveProperty('distribution');
    expect(parsed.crews[0]).not.toHaveProperty('chatDistribution');
    expect(parsed.crews[0]!.workers.map((worker) => worker.bindingId)).toEqual(['giz']);
  });

  it('drops them on the next crew write and keeps everything else', async () => {
    const sharedData = { since: '2026-12-12T00:00:00Z', by: 'op', admissionReceipt: 'r', admissions: { unit: ['mag', 'giz'] } };
    const legacy = crewDocument({ distribution: 'crewOrder', chatDistribution: { 'g@g.us': 'synergetic' }, sharedData,
      startingDefault: { chats: [{ chatId: 'g@g.us', botProfileId: 'p1' }], people: [], capturedAt: 'x', capturedBy: 'op', capturedFrom: 'mag' } });
    let stored: unknown = legacy;
    const tx = {
      crewRoster: {
        findUnique: vi.fn(async () => ({ valueJson: stored })),
        upsert: vi.fn(async ({ create, update }: { create: { valueJson: unknown }; update: { valueJson: unknown } }) => { stored = update.valueJson ?? create.valueJson; })
      },
      $executeRaw: vi.fn(async () => 0)
    };
    const db = { ...tx, $transaction: vi.fn(async (run: (client: typeof tx) => Promise<unknown>) => run(tx)) };
    const registry = new CrewRegistry(db as never, { record: vi.fn(async () => undefined) } as never);
    expect('setDistribution' in registry).toBe(false);
    await registry.setDuties({ crewId: 'crew-1', workerBindingId: 'giz', duties: ['standby', 'privateMessages'], actor: 'op' });
    const crew = (stored as { crews: Array<Record<string, unknown>> }).crews[0]!;
    expect(crew).not.toHaveProperty('distribution');
    expect(crew).not.toHaveProperty('chatDistribution');
    expect(crew).toEqual(expect.objectContaining({ id: 'crew-1', employerBindingId: 'mag', sharedData }));
    expect(crew).not.toHaveProperty('startingDefault');
    expect(crew.workers).toEqual([expect.objectContaining({ bindingId: 'giz', duties: ['standby', 'privateMessages'] })]);
  });
});

// Exercise the command API with an in-memory roster. PostgreSQL coverage lives in unitAuthority.
vi.mock('../src/platform/governance/crews/crewStore', () => ({
  saveRoster: async (tx: { crewRoster: { upsert: (input: unknown) => Promise<void> } }, valueJson: unknown) =>
    tx.crewRoster.upsert({ where: { key: CREWS_SETTING_KEY }, create: { valueJson }, update: { valueJson } })
}));
