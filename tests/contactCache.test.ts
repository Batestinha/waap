import { describe, expect, it, vi } from 'vitest';
import { ContactCacheService } from '../src/platform/governance/authz/contactCache';

describe('ContactCacheService', () => {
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
    waContactSnapshot: {
      findUnique: vi.fn(async ({ where }: { where: { wid: string } }) => rows.get(where.wid) ?? null),
      findMany: vi.fn(async (args?: { where?: { active?: boolean } }) => {
        const values = [...rows.values()];
        if (args?.where?.active === undefined) {
          return values;
        }
        return values.filter((row) => row.active === args.where?.active);
      }),
      update: vi.fn(async ({ where, data }: { where: { wid: string }; data: Partial<FakeContactRow> }) => {
        const existing = rows.get(where.wid);
        if (!existing) {
          throw new Error(`missing row ${where.wid}`);
        }
        const updated = { ...existing, ...data };
        rows.set(where.wid, updated);
        return updated;
      }),
      upsert: vi.fn(async ({
        where,
        create,
        update
      }: {
        where: { wid: string };
        create: FakeContactRow;
        update: Partial<FakeContactRow>;
      }) => {
        const existing = rows.get(where.wid);
        const next = existing ? { ...existing, ...update } : create;
        rows.set(where.wid, next);
        return next;
      })
    }
  };
}
