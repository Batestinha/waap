import { currentScopeClockContext, withScopeClockContext } from '../src/platform/governance/scopes/scopeClockContext';
import { createPluginGroupTimezoneResolver } from '../src/platform/pluginRuntime/runtime/pluginGroupTimezones';
import type { BotPlugin } from '../src/platform/pluginRuntime/types';
import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { z } from 'zod';
import { ScopeClockService, bindScopeClockDefaults, preserveStoredScopeClockDefaults, scopeClockMetadataSchema, scopeTimezoneSchema } from '../src/platform/governance/scopes/scopeClock';
import { ScopeManager } from '../src/platform/governance/scopes/scopeManager';
import { PluginManager } from '../src/platform/pluginRuntime/manager/pluginManager';
import { validatePluginManifest } from '../src/platform/pluginRuntime/manifest';

function harness() {
  const scopes = [
    { id: 'root', parentScopeId: null, whatsAppAccountId: 'account', timezone: 'Europe/Lisbon' },
    { id: 'child', parentScopeId: 'root', whatsAppAccountId: 'account', timezone: null },
    { id: 'unset', parentScopeId: null, whatsAppAccountId: 'account', timezone: null },
    { id: 'foreign', parentScopeId: null, whatsAppAccountId: 'other', timezone: 'Asia/Tokyo' }
  ];
  const instances = [{ pluginId: 'example.glasshouse', botProfileId: 'child', enabled: true, configJson: { local: { zone: 'invalid legacy timezone' }, value: 7 } }];
  // The foreign fixture is another account's Global profile. Other profiles are reusable.
  const accessible = (item: typeof scopes[number], where: any) => item.id === where.id &&
    (where.OR ?? [where]).some((clause: any) => clause.whatsAppAccountId === item.whatsAppAccountId ||
      (clause.kind?.not === 'GLOBAL' && item.id !== 'foreign'));
  const db = {
    botProfile: {
      findFirst: vi.fn(async ({ where }: any) => scopes.find((scope) => accessible(scope, where)) ?? null),
      findUnique: vi.fn(async ({ where }: any) => scopes.find((scope) => scope.id === where.id) ?? null),
      updateMany: vi.fn(async ({ where, data }: any) => {
        const scope = scopes.find((item) => accessible(item, where));
        if (!scope) return { count: 0 };
        Object.assign(scope, data);
        return { count: 1 };
      })
    },
    pluginInstance: {
      findMany: vi.fn(async () => instances),
      findUnique: vi.fn(async () => instances[0]),
      upsert: vi.fn(async ({ update }: any) => { Object.assign(instances[0]!, update); return instances[0]; })
    }
  } as unknown as PrismaClient;
  return { scopes, instances, db, clocks: new ScopeClockService(db, 'account') };
}

describe('scope clock', () => {
  it('resolves the selected scope, nearest configured ancestor, and UTC independently of language', async () => {
    const { scopes, clocks } = harness();
    expect(await clocks.resolve('child')).toEqual({ configuredTimezone: null, effectiveTimezone: 'Europe/Lisbon', timezoneSource: { kind: 'ancestor', scopeId: 'root' } });
    scopes[1]!.timezone = 'Asia/Tokyo';
    expect(await clocks.resolve('child')).toEqual({ configuredTimezone: 'Asia/Tokyo', effectiveTimezone: 'Asia/Tokyo', timezoneSource: { kind: 'scope', scopeId: 'child' } });
    expect(await clocks.resolve('unset')).toEqual({ configuredTimezone: null, effectiveTimezone: 'UTC', timezoneSource: { kind: 'default', scopeId: null } });
  });

  it('rejects inaccessible and cyclic profiles and stops at another bot’s defaults', async () => {
    const { scopes, clocks } = harness();
    await expect(clocks.clockFor('foreign')).rejects.toThrow('Unknown scope');
    await expect(clocks.clockFor('missing')).rejects.toThrow('Unknown scope');
    scopes[1]!.parentScopeId = 'foreign';
    expect(await clocks.resolve('child')).toMatchObject({ effectiveTimezone: 'UTC', timezoneSource: { kind: 'default' } });
    scopes[1]!.parentScopeId = 'child';
    await expect(clocks.clockFor('child')).rejects.toThrow('cycle');
  });

  it('validates IANA zones and applies account checks when saving or clearing a timezone', async () => {
    const { db, scopes } = harness();
    const manager = new ScopeManager(db, 'account');
    for (const value of ['pt-PT', '+01:00', 'Europe/Unknown', '']) expect(scopeTimezoneSchema.safeParse(value).success).toBe(false);
    expect((await manager.setTimezone('child', ' Europe/Lisbon '))?.effectiveTimezone).toBe('Europe/Lisbon');
    expect((await manager.setTimezone('child', null))?.timezoneSource.kind).toBe('ancestor');
    expect(scopes[1]!.timezone).toBeNull();
    expect(await manager.setTimezone('foreign', 'UTC')).toBeNull();
    expect(scopes[3]!.timezone).toBe('Asia/Tokyo');
    await expect(manager.setTimezone('child', 'pt-PT')).rejects.toThrow('IANA');
  });

  it('formats the original cutoff, observes daylight saving, and parses local time independently of the host', async () => {
    const { clocks } = harness();
    const clock = await clocks.clockFor('child');
    const time = { hour: '2-digit', minute: '2-digit', second: '2-digit', hourCycle: 'h23' } as const;
    expect(clock.format(new Date('2026-09-12T11:22:57Z'), 'pt-PT', time)).toBe('12:22:57');
    expect(clock.format(new Date('2026-01-12T11:22:57Z'), 'pt-PT', time)).toBe('11:22:57');
    expect(clock.parseLocalDateTime('2026-09-12 12:22')).toMatchObject({ status: 'ok', date: new Date('2026-09-12T11:22:00Z') });
    expect(clock.localDate(new Date('2026-09-12T23:30:00Z'))).toEqual({ year: 2026, month: 9, day: 13 });
    expect(clock.parseLocalDateTime('2026-03-29 01:30').status).toBe('invalid');
  });

  it('resolves new settings on subsequent calls while retaining existing clock and deadline snapshots', async () => {
    const { clocks, scopes } = harness();
    const first = await clocks.clockFor('child');
    const deadline = new Date('2026-09-12T11:22:57Z');
    scopes[0]!.timezone = 'Asia/Tokyo';
    expect((await clocks.clockFor('child')).timezone).toBe('Asia/Tokyo');
    expect(first.timezone).toBe('Europe/Lisbon');
    expect(deadline.toISOString()).toBe('2026-09-12T11:22:57.000Z');
  });

  it('binds derived paths without modifying persisted settings or explicit resource timezones', () => {
    const config = { defaults: { timezone: 'America/New_York' }, event: { timezone: 'Asia/Tokyo' } };
    expect(bindScopeClockDefaults(config, { timezoneConfigPaths: ['defaults.timezone'] }, 'Europe/Lisbon')).toEqual({ defaults: { timezone: 'Europe/Lisbon' }, event: { timezone: 'Asia/Tokyo' } });
    expect(config.defaults.timezone).toBe('America/New_York');
    const metadata = { timezoneConfigPaths: ['defaults.timezone'] };
    const bound = bindScopeClockDefaults(config, metadata, 'Europe/Lisbon');
    expect(preserveStoredScopeClockDefaults(bound, metadata, config)).toEqual(config);
    expect(preserveStoredScopeClockDefaults(bound, metadata, { event: config.event })).toEqual({ defaults: {}, event: config.event });
    expect(scopeClockMetadataSchema.safeParse({ timezoneConfigPaths: ['__proto__.timezone'] }).success).toBe(false);
    expect(scopeClockMetadataSchema.safeParse({ timezoneConfigPaths: ['zone', 'zone'] }).success).toBe(false);
  });

  it('uses a resource clock only in its scope and group, preserving scope and resource snapshots', async () => {
    const { db, scopes } = harness();
    const provider = vi.fn(async (scopeId: string, groupWid: string) => scopeId === 'child' && groupWid === 'tokyo@g.us'
      ? { timezone: 'Asia/Tokyo', pluginId: 'example.glasshouse', resourceId: 'glasshouse-1' } : undefined);
    const service = new ScopeClockService(db, 'account', provider);
    const clock = await service.clockFor('child', { groupWid: 'tokyo@g.us' });
    expect(clock.timezone).toBe('Asia/Tokyo');
    expect(clock.timezoneSource).toMatchObject({ kind: 'resource', pluginId: 'example.glasshouse', resourceId: 'glasshouse-1' });
    scopes[0]!.timezone = 'America/New_York';
    expect((await service.clockFor('child', { groupWid: 'tokyo@g.us' })).timezone).toBe('Asia/Tokyo');
    expect((await service.clockFor('child', { groupWid: 'ordinary@g.us' })).timezone).toBe('America/New_York');
    expect((await service.clockFor('child')).timezone).toBe('America/New_York');
    expect(clock.timezone).toBe('Asia/Tokyo');
    await expect(service.clockFor('foreign', { groupWid: 'tokyo@g.us' })).rejects.toThrow('Unknown scope');
    await expect(service.clockFor('child', { scopeId: 'root', groupWid: 'tokyo@g.us' })).rejects.toThrow('different scope');
  });

  it('isolates concurrent and nested operation clocks and clears them after completion', async () => {
    const read = (groupWid: string) => withScopeClockContext({ scopeId: 'child', groupWid }, async () => {
      await Promise.resolve();
      expect(currentScopeClockContext('root')).toEqual({});
      await withScopeClockContext({ scopeId: 'root', groupWid: 'nested@g.us' }, async () => {
        await Promise.resolve();
        expect(currentScopeClockContext('child')).toEqual({});
      });
      return currentScopeClockContext('child').groupWid;
    });
    expect(await Promise.all([read('tokyo@g.us'), read('lisbon@g.us')])).toEqual(['tokyo@g.us', 'lisbon@g.us']);
    expect(currentScopeClockContext('child')).toEqual({});
  });

  it('requires declared, enabled and unambiguous resource providers without knowing plugin names', async () => {
    const makePlugin = (id: string): BotPlugin => ({
      manifest: { pluginId: id, scopeClock: { timezoneConfigPaths: [], providesGroupTimezones: true } } as unknown as BotPlugin['manifest'],
      resolveGroupTimezone: ({ scopeId, groupWid }) => scopeId === 'child' && groupWid === 'glasshouse@g.us'
        ? { timezone: 'Asia/Tokyo', resourceId: 'glasshouse-1' } : undefined
    });
    const fixture = makePlugin('example.glasshouse');
    const enabled = vi.fn(async () => true);
    const resolver = createPluginGroupTimezoneResolver({ plugins: [fixture], isEnabled: enabled, databasesFor: () => undefined });
    expect(await resolver('child', 'glasshouse@g.us')).toEqual({ timezone: 'Asia/Tokyo', pluginId: 'example.glasshouse', resourceId: 'glasshouse-1' });
    expect(await resolver('child', 'elsewhere@g.us')).toBeUndefined();
    enabled.mockResolvedValue(false);
    expect(await resolver('child', 'glasshouse@g.us')).toBeUndefined();
    const ambiguous = createPluginGroupTimezoneResolver({ plugins: [fixture, makePlugin('example.other')], isEnabled: async () => true, databasesFor: () => undefined });
    await expect(ambiguous('child', 'glasshouse@g.us')).rejects.toThrow('Multiple resources');
    expect(() => createPluginGroupTimezoneResolver({ plugins: [{ ...fixture, manifest: { ...fixture.manifest, scopeClock: { timezoneConfigPaths: [] } } }], isEnabled: enabled, databasesFor: () => undefined })).toThrow('declaration mismatch');
  });

  it('gives an unrelated fixture plugin identical individual and batched configuration', async () => {
    const { db, instances } = harness();
    const manifest = validatePluginManifest({
      pluginId: 'example.glasshouse', kind: 'managed_group', version: '1.0.0', coreApiRange: '>=0.2.0',
      messageNamespace: 'example.glasshouse', descriptionKey: 'example.glasshouse.description',
      defaultMessages: { 'example.glasshouse.description': 'Glasshouse fixture' },
      commands: ['/glasshouse'], requiredPermissions: [], requiredBotCapabilities: [], dangerousActions: [], backgroundJobs: [], cancellation: { workflows: [] },
      scopeClock: { timezoneConfigPaths: ['local.zone'] },
      configSchema: z.object({ local: z.object({ zone: scopeTimezoneSchema.default('UTC') }).default({}), value: z.number() })
    });
    const manager = new PluginManager(db, [manifest], undefined, { whatsAppAccountId: 'account' });
    const single = await manager.resolveConfig(manifest.pluginId, 'child');
    const batch = (await manager.resolveDispatchConfigs({ pluginIds: [manifest.pluginId], scopeIds: ['child'] })).get('child')?.get(manifest.pluginId);
    expect(single.config).toEqual({ local: { zone: 'Europe/Lisbon' }, value: 7 });
    expect(batch).toMatchObject({ kind: 'enabled', config: single.config });
    expect(instances[0]!.configJson.local.zone).toBe('invalid legacy timezone');
    manager.setGroupTimezoneResolver(async (_scopeId, groupWid) => groupWid === 'tokyo@g.us'
      ? { timezone: 'Asia/Tokyo', pluginId: 'example.glasshouse', resourceId: 'glasshouse-1' } : undefined);
    const clockContext = { scopeId: 'child', groupWid: 'tokyo@g.us' };
    const contextual = await withScopeClockContext(clockContext, () => manager.resolveConfig(manifest.pluginId, 'child'));
    const contextualBatch = (await manager.resolveDispatchConfigs({ pluginIds: [manifest.pluginId], scopeIds: ['child'], clockContexts: new Map([['child', clockContext]]) })).get('child')?.get(manifest.pluginId);
    expect(contextual.config.local).toEqual({ zone: 'Asia/Tokyo' });
    expect(contextualBatch).toMatchObject({ kind: 'enabled', config: contextual.config });
    expect((await manager.resolveConfig(manifest.pluginId, 'child')).config.local).toEqual({ zone: 'Europe/Lisbon' });
    await manager.configure(manifest.pluginId, 'child', { local: { zone: 'Asia/Tokyo' }, value: 8 });
    expect(instances[0]!.configJson).toEqual({ local: { zone: 'invalid legacy timezone' }, value: 8 });
    expect((await manager.resolveConfig(manifest.pluginId, 'child')).config).toEqual({ local: { zone: 'Europe/Lisbon' }, value: 8 });
    await expect(manager.configure(manifest.pluginId, 'child', null)).rejects.toThrow('must be an object');
  });
});
