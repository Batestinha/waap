import { describe, expect, it, vi } from 'vitest';
import { PrismaPluginDataStore } from '../src/platform/pluginRuntime/manager/pluginDataStore';
import { MemoryPluginDataStore } from './platform/plugins/official/testUtils';

describe('PluginDataStore list', () => {
  it('enumerates only records bound to the Prisma store plugin', async () => {
    const records = [
      {
        id: 'record-1',
        pluginId: 'official.example-a',
        scopeId: null,
        key: 'global-state',
        valueJson: { version: 1 }
      },
      {
        id: 'record-2',
        pluginId: 'official.example-b',
        scopeId: 'scope-b',
        key: 'private-state',
        valueJson: { private: true }
      },
      {
        id: 'record-3',
        pluginId: 'official.example-a',
        scopeId: 'scope-a',
        key: 'scoped-state',
        valueJson: ['one', 'two']
      }
    ];
    const findMany = vi.fn(async (input: {
      where: { pluginId: string };
      select: Record<string, boolean>;
      orderBy: { id: 'asc' };
    }) => records
      .filter((record) => record.pluginId === input.where.pluginId)
      .map(({ id, scopeId, key, valueJson }) => ({ id, scopeId, key, valueJson })));
    const store = new PrismaPluginDataStore('official.example-a', {
      pluginDataRecord: { findMany }
    } as never);

    await expect(store.list()).resolves.toEqual([
      {
        id: 'record-1',
        scopeId: null,
        unitId: undefined,
        key: 'global-state',
        valueJson: { version: 1 }
      },
      {
        id: 'record-3',
        scopeId: 'scope-a',
        unitId: 'scope-a',
        key: 'scoped-state',
        valueJson: ['one', 'two']
      }
    ]);
    expect(findMany).toHaveBeenCalledWith({
      where: { pluginId: 'official.example-a' },
      select: {
        id: true,
        scopeId: true,
        key: true,
        valueJson: true
      },
      orderBy: { id: 'asc' }
    });
  });

  it('enumerates account-bound unit records and global records', async () => {
    const findLinks = vi.fn(async () => [
      { group: { chatId: 'group-a@g.us' } }, { group: { chatId: 'group-b@g.us' } }
    ]);
    const findMemberships = vi.fn(async () => [{ unitId: 'unit-a' }, { unitId: 'unit-b' }]);
    const findMany = vi.fn(async () => []);
    const store = new PrismaPluginDataStore('official.example-a', {
      chatProfile: { findMany: findLinks },
      unitChat: { findMany: findMemberships },
      pluginDataRecord: { findMany }
    } as never, { whatsAppAccountId: 'account-a' });

    await expect(store.list()).resolves.toEqual([]);

    expect(findLinks).toHaveBeenCalledWith({
      where: { botProfile: { whatsAppAccountId: 'account-a' } },
      select: { group: { select: { chatId: true } } }
    });
    expect(findMemberships).toHaveBeenCalledWith({
      where: { chatId: { in: ['group-a@g.us', 'group-b@g.us'] } },
      select: { unitId: true },
      distinct: ['unitId'],
      orderBy: { unitId: 'asc' }
    });
    expect(findMany).toHaveBeenCalledWith({
      where: {
        pluginId: 'official.example-a',
        OR: [
          { scopeId: null },
          { scopeId: { in: ['unit-a', 'unit-b'] } }
        ]
      },
      select: {
        id: true,
        scopeId: true,
        key: true,
        valueJson: true
      },
      orderBy: { id: 'asc' }
    });
  });

  it('enumerates global and scoped memory records while preserving identity on update', async () => {
    const store = new MemoryPluginDataStore();
    await store.set('global-state', { version: 1 });
    await store.set('scoped-state', { enabled: true }, 'scope-a');
    const initial = await store.list();

    await store.set('global-state', { version: 2 });

    await expect(store.list()).resolves.toEqual([
      {
        id: initial[0]?.id,
        scopeId: null,
        key: 'global-state',
        valueJson: { version: 2 }
      },
      {
        id: initial[1]?.id,
        scopeId: 'scope-a',
        key: 'scoped-state',
        valueJson: { enabled: true }
      }
    ]);
    expect(initial[0]?.id).toMatch(/^memory-plugin-data-/);
    expect(initial[1]?.id).toMatch(/^memory-plugin-data-/);
    expect(store.values()).toEqual([{ version: 2 }, { enabled: true }]);
  });

  it('keeps an explicit scope named global distinct from the global scope', async () => {
    const store = new MemoryPluginDataStore();
    await store.set('same-key', 'unscoped');
    await store.set('same-key', 'scoped', 'global');

    await expect(store.list()).resolves.toEqual([
      expect.objectContaining({ scopeId: null, key: 'same-key', valueJson: 'unscoped' }),
      expect.objectContaining({ scopeId: 'global', key: 'same-key', valueJson: 'scoped' })
    ]);
  });
});
