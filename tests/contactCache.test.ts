import { describe, expect, it, vi } from 'vitest';
import { ContactCacheService } from '../src/platform/governance/authz/contactCache';

describe('ContactCacheService', () => {
  it('isolates saved names and membership by WhatsApp account',async () => {
    const rows=[{whatsAppAccountId:'a',wid:'same@c.us',displayName:'Alice in A',active:true},{whatsAppAccountId:'b',wid:'same@c.us',displayName:'Alice in B',active:true}];
    const db={whatsAppAccountContact:{
      findUnique:vi.fn(async ({where}:{where:{whatsAppAccountId_wid:{whatsAppAccountId:string;wid:string}}}) => rows.find(row => row.whatsAppAccountId === where.whatsAppAccountId_wid.whatsAppAccountId && row.wid === where.whatsAppAccountId_wid.wid) ?? null),
      findMany:vi.fn(async ({where}:{where:{whatsAppAccountId:string}}) => rows.filter(row=>row.whatsAppAccountId === where.whatsAppAccountId))
    },waContactSnapshot:{findMany:vi.fn(() => {throw new Error('Legacy global address book must not be read');})}};
    expect(await new ContactCacheService(db as never,'a').activeContacts()).toEqual([{wid:'same@c.us',displayName:'Alice in A'}]);
    expect(await new ContactCacheService(db as never,'b').activeContacts()).toEqual([{wid:'same@c.us',displayName:'Alice in B'}]);
    expect(await new ContactCacheService(db as never,'c').isKnownContact('same@c.us')).toBe(false);
    expect(db.waContactSnapshot.findMany).not.toHaveBeenCalled();
  });
  it('uses active cached contacts without a live transport lookup', async () => {
    const db = fakeDb([{ wid: 'alice@c.us', active: true }]);
    const transport = {
      isKnownContact: vi.fn(async () => false)
    };

    await expect(new ContactCacheService(db as never).isKnownContact('alice@c.us', transport)).resolves.toBe(true);
    expect(transport.isKnownContact).not.toHaveBeenCalled();
  });

  it('falls back to live contact lookup and warms the cache', async () => {
    const db = fakeDb([]);
    const transport = {
      isKnownContact: vi.fn(async () => true)
    };

    await expect(new ContactCacheService(db as never).isKnownContact('bob@c.us', transport)).resolves.toBe(true);

    expect(transport.isKnownContact).toHaveBeenCalledWith('bob@c.us');
    expect(db.rows.get('bob@c.us')).toMatchObject({
      wid: 'bob@c.us',
      active: true,
      missedRefreshes: 0
    });
  });

  it('keeps missing contacts active until repeated refresh misses', async () => {
    const db = fakeDb([{ wid: 'carol@c.us', active: true, missedRefreshes: 1 }]);
    const service = new ContactCacheService(db as never);
    const transport = {
      getKnownContacts: vi.fn(async () => [])
    };

    await expect(service.refresh(transport)).resolves.toBe(0);
    expect(db.rows.get('carol@c.us')).toMatchObject({ active: true, missedRefreshes: 2 });

    await expect(service.refresh(transport)).resolves.toBe(0);
    expect(db.rows.get('carol@c.us')).toMatchObject({ active: false, missedRefreshes: 3 });
  });
});

interface FakeContactRow {
  wid: string;
  displayName?: string | null;
  active: boolean;
  missedRefreshes: number;
  firstSeenAt: Date;
  lastSeenAt: Date;
  lastRefreshAt: Date;
}

function fakeDb(seed: Array<Partial<FakeContactRow> & { wid: string }>) {
  const rows = new Map<string, FakeContactRow>();
  for (const row of seed) {
    rows.set(row.wid, {
      displayName: null,
      active: true,
      missedRefreshes: 0,
      firstSeenAt: new Date('2026-06-10T00:00:00.000Z'),
      lastSeenAt: new Date('2026-06-10T00:00:00.000Z'),
      lastRefreshAt: new Date('2026-06-10T00:00:00.000Z'),
      ...row
    });
  }

  return {
    rows,
    whatsAppAccountContact: {
      findUnique: vi.fn(async ({ where }: { where: { whatsAppAccountId_wid:{wid:string} } }) => rows.get(where.whatsAppAccountId_wid.wid) ?? null),
      findMany: vi.fn(async (args?: { where?: { active?: boolean } }) => {
        const values = [...rows.values()];
        if (args?.where?.active === undefined) {
          return values;
        }
        return values.filter((row) => row.active === args.where?.active);
      }),
      update: vi.fn(async ({ where, data }: { where: { whatsAppAccountId_wid:{wid:string} }; data: Partial<FakeContactRow> }) => {
        const existing = rows.get(where.whatsAppAccountId_wid.wid);
        if (!existing) {
          throw new Error(`missing row ${where.whatsAppAccountId_wid.wid}`);
        }
        const updated = { ...existing, ...data };
        rows.set(where.whatsAppAccountId_wid.wid, updated);
        return updated;
      }),
      upsert: vi.fn(async ({
        where,
        create,
        update
      }: {
        where: { whatsAppAccountId_wid:{wid:string} };
        create: FakeContactRow;
        update: Partial<FakeContactRow>;
      }) => {
        const existing = rows.get(where.whatsAppAccountId_wid.wid);
        const next = existing ? { ...existing, ...update } : create;
        rows.set(where.whatsAppAccountId_wid.wid, next);
        return next;
      })
    }
  };
}
