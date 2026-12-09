import { describe, expect, it, vi } from 'vitest';
import { CrewWorkArbiter, crewMessageWorkKey, rankCrewBots, crewDistributionFor } from '../src/platform/governance/crews/crewWork';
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
    botSetting: { findUnique: vi.fn(async ({ where }: { where: { key: string } }) =>
      where.key === CREWS_SETTING_KEY ? { valueJson: input.document ?? crewDocument() } : null) },
    groupRegistry: { findMany: vi.fn(async ({ where }: { where: { runtimeBindingId: { in: string[] } } }) => input.acting
      .filter((row) => where.runtimeBindingId.in.includes(row.bindingId))
      .map((row) => ({ runtimeBindingId: row.bindingId, binding: { whatsAppAccountId: row.accountId },
        chatProfiles: [{ botProfile: { pluginInstances: row.plugins.map((pluginId) => ({ pluginId })) } }] }))) },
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
    now: () => 1_000_000, sleep, paceOutlook: outlook, profilesMode: async () => ({ v2: input.v2 ?? true })
  });
  return { db, claims, sleep, arbiter };
}

const both = (plugins: string[] = ['events']): Acting[] => [
  { bindingId: 'mag', accountId: 'acc-mag', plugins },
  { bindingId: 'giz', accountId: 'acc-giz', plugins }
];

describe('crew work distribution', () => {
  it('ranks in crew order, or by pace with an even spread among equally quick bots', () => {
    const members = ['mag', 'giz', 'third'];
    const eligible = new Set(['giz', 'third', 'mag']);
    expect(rankCrewBots({ members, eligible, mode: 'crewOrder', workKey: 'w', now: 0 })).toEqual(['mag', 'giz', 'third']);
    const startAt = new Map([['mag', 30_000], ['giz', 500], ['third', 1_000]]);
    const ranked = rankCrewBots({ members, eligible, mode: 'synergetic', workKey: 'w', startAt, now: 0 });
    expect(ranked[2]).toBe('mag');
    expect(new Set(ranked.slice(0, 2))).toEqual(new Set(['giz', 'third']));
    const firsts = new Set(Array.from({ length: 40 }, (_, index) =>
      rankCrewBots({ members, eligible: new Set(['giz', 'third']), mode: 'synergetic', workKey: `w${index}`, startAt, now: 0 })[0]));
    expect(firsts).toEqual(new Set(['giz', 'third']));
  });

  it('keys a message by its chat and WhatsApp id, the same for every bot that received it', () => {
    expect(crewMessageWorkKey('command', { chatId: 'g@g.us', id: 'false_g@g.us_3EB0ABC_123@lid' })).toBe('command:g@g.us:3EB0ABC');
    expect(crewMessageWorkKey('command', { chatId: 'g@g.us', id: 'plain-id' })).toBe('command:g@g.us:plain-id');
  });

  it('changes nothing while v2 is off, outside a crew, or when the bot acts alone', async () => {
    expect(await setup({ acting: both(), v2: false }).arbiter('mag').decide({ chatId: 'g', workKey: 'w' })).toBe('solo');
    expect(await setup({ acting: both(), document: { version: 1, crews: [] } }).arbiter('mag').decide({ chatId: 'g', workKey: 'w' })).toBe('solo');
    expect(await setup({ acting: [both()[0]!] }).arbiter('mag').decide({ chatId: 'g', workKey: 'w' })).toBe('solo');
  });

  it('in crew order the employer claims at once and the worker, after its turn, leaves it', async () => {
    const { arbiter, sleep, claims } = setup({ acting: both() });
    expect(await arbiter('mag').decide({ chatId: 'g', workKey: 'w', pluginId: 'events' })).toBe('mine');
    expect(sleep).not.toHaveBeenCalled();
    expect(await arbiter('giz').decide({ chatId: 'g', workKey: 'w', pluginId: 'events' })).toBe('theirs');
    expect(sleep).toHaveBeenCalledWith(4_000);
    expect(claims.get('crew-1:w')).toBe('mag');
  });

  it('lets the next bot take the work when the first one never claims it', async () => {
    const { arbiter } = setup({ acting: both() });
    expect(await arbiter('giz').decide({ chatId: 'g', workKey: 'w' })).toBe('mine');
  });

  it('leaves a plugin\'s work to the crew bot whose profile enables it', async () => {
    const acting: Acting[] = [{ bindingId: 'mag', accountId: 'acc-mag', plugins: ['events'] }, { bindingId: 'giz', accountId: 'acc-giz', plugins: ['news'] }];
    const { arbiter } = setup({ acting });
    expect(await arbiter('mag').decideMany({ chatId: 'g', items: [{ workKey: 'a', pluginId: 'events' }, { workKey: 'b', pluginId: 'news' }] }))
      .toEqual(['solo', 'theirs']);
    expect(await arbiter('giz').decideMany({ chatId: 'g', items: [{ workKey: 'a', pluginId: 'events' }, { workKey: 'b', pluginId: 'news' }] }))
      .toEqual(['theirs', 'solo']);
  });

  it('in synergetic mode the bot that can start soonest goes first', async () => {
    const document = crewDocument({ chatDistribution: { g: 'synergetic' } });
    const { arbiter, sleep } = setup({ acting: both(), document, outlook: { 'acc-mag': 60_000, 'acc-giz': 0 } });
    expect(await arbiter('giz').decide({ chatId: 'g', workKey: 'w' })).toBe('mine');
    expect(sleep).not.toHaveBeenCalled();
    expect(await arbiter('mag').decide({ chatId: 'g', workKey: 'w' })).toBe('theirs');
    expect(await arbiter('mag').decide({ chatId: 'other', workKey: 'w2' })).toBe('mine');
  });
});

describe('crew distribution setting', () => {
  it('keeps the crew mode and per-chat overrides in the crew document and drops unknown modes', () => {
    const parsed = parseCrewDocument(crewDocument({ distribution: 'synergetic', chatDistribution: { a: 'crewOrder', b: 'chaos' } }));
    expect(parsed.crews[0]).toEqual(expect.objectContaining({ distribution: 'synergetic', chatDistribution: { a: 'crewOrder' } }));
    expect(crewDistributionFor(parsed.crews[0]!, 'a')).toBe('crewOrder');
    expect(crewDistributionFor(parsed.crews[0]!, 'z')).toBe('synergetic');
    expect(crewDistributionFor(parseCrewDocument(crewDocument()).crews[0]!, 'z')).toBe('crewOrder');
  });

  it('sets and clears modes through the registry', async () => {
    let stored: unknown = crewDocument();
    const tx = {
      botSetting: {
        findUnique: vi.fn(async () => ({ valueJson: stored })),
        upsert: vi.fn(async ({ create, update }: { create: { valueJson: unknown }; update: { valueJson: unknown } }) => { stored = update.valueJson ?? create.valueJson; })
      },
      $executeRaw: vi.fn(async () => 0)
    };
    const db = { ...tx, $transaction: vi.fn(async (run: (client: typeof tx) => Promise<unknown>) => run(tx)) };
    const audit = { record: vi.fn(async () => undefined) };
    const registry = new CrewRegistry(db as never, audit as never);
    await registry.setDistribution({ crewId: 'crew-1', mode: 'synergetic', actor: 'op' });
    await registry.setDistribution({ crewId: 'crew-1', mode: 'crewOrder', chatId: 'g@g.us', actor: 'op' });
    expect(parseCrewDocument(stored).crews[0]).toEqual(expect.objectContaining({ distribution: 'synergetic', chatDistribution: { 'g@g.us': 'crewOrder' } }));
    await registry.setDistribution({ crewId: 'crew-1', mode: null, chatId: 'g@g.us', actor: 'op' });
    expect(parseCrewDocument(stored).crews[0]!.chatDistribution).toBeUndefined();
    expect(() => registry.setDistribution({ crewId: 'crew-1', mode: null, actor: 'op' })).toThrow('Only a chat override');
    expect(audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'runtime.crew.distribution_changed' }));
  });
});
