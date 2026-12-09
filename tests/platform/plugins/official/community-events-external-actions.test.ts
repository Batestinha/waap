import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { afterEach, expect, it, vi } from 'vitest';
import { createPluginDatabaseRegistry, migratePluginDatabases, type PluginDatabaseRegistry } from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import { PluginExternalActionRegistry } from '../../../../src/platform/pluginRuntime/runtime/pluginExternalActionRegistry';
import { logger } from '../../../../src/platform/logging/logger';
import { eventsDatabases, eventsManifest } from '../../../../.cache/official-plugin-tests/community-events/src/manifest';
import { registerEventsExternalActions } from '../../../../.cache/official-plugin-tests/community-events/src/externalActions';
import { startRecoverySweep } from '../../../../.cache/official-plugin-tests/community-events/src/recoverySweep';
import { bindHostPluginJobs, runtimeContext } from './testUtils';

const fixtures: Array<{ rootDir: string; database: PluginDatabaseRegistry }> = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const fixture of fixtures.splice(0)) {
    fixture.database.closeAll();
    await rm(fixture.rootDir, { recursive: true, force: true });
  }
});

it('retains event recovery action URLs and scope fences through the generic host registry', async () => {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'events-external-'));
  const options = { rootDir, whatsAppAccountId: 'fixture-account', pluginId: eventsManifest.pluginId,
    declarations: eventsDatabases, packageDir: path.resolve('.cache/official-plugin-tests/community-events/src') };
  await migratePluginDatabases(options);
  const database = createPluginDatabaseRegistry(options);
  fixtures.push({ rootDir, database });
  const context = runtimeContext({ pluginId: eventsManifest.pluginId, manifest: eventsManifest, config: {} });
  context.databases = database;
  const command = bindHostPluginJobs({ ...context, flowEngine: {}, setConfig: vi.fn() }) as never;
  const registration = { ...context, commandContext: () => command, runtimeContext: () => context };
  let loaded = true;
  const registry = new PluginExternalActionRegistry({ logger, audit: { record: vi.fn() } as never,
    isPluginLoaded: () => loaded, pluginManager: { isEnabled: async () => false } });
  // The pinned plugin declares its own context type.
  const actions = registerEventsExternalActions(registration as never);
  registry.register({ manifest: eventsManifest }, actions);
  // The host registers whatever the plugin declares; the count follows the pinned plugin version.
  expect(actions.map((action) => action.actionId)).toEqual(expect.arrayContaining(['official.community-events.terminate',
    'official.community-events.retryCancellationCleanup', 'official.community-events.publishCalendar', 'official.community-events.replaceRejectedChild']));
  await expect(registry.execute('official.community-events.terminate', { scopeId: 'other-scope', eventId: 'unknown' }))
    .resolves.toMatchObject({ status: 'not_found' });
  await expect(registry.execute('official.community-events.retryCancellationCleanup', { scopeId: 'retained', eventId: 'unknown' }))
    .resolves.toMatchObject({ status: 'not_available' });
  await expect(registry.execute('official.community-events.publishCalendar', { scopeId: 'disabled', calendarId: 'events' }))
    .rejects.toMatchObject({ statusCode: 403 });
  await expect(registry.execute('official.community-events.replaceRejectedChild', { scopeId: 'retained', eventId: 'unknown', confirm: false }))
    .rejects.toMatchObject({ statusCode: 400 });
  expect(context.queue.add).not.toHaveBeenCalled();
  loaded = false;
  await expect(registry.execute('official.community-events.terminate', { scopeId: 'retained', eventId: 'unknown' }))
    .rejects.toMatchObject({ statusCode: 404 });
});

it('drains pending recovery sweeps before shutdown without overlapping or admitting later work', async () => {
  vi.useFakeTimers();
  let release!: () => void;
  const blocked = new Promise<void>(resolve => { release = resolve; });
  const run = vi.fn(() => blocked);
  const stop = startRecoverySweep({ intervalMs: 10, immediate: true, run, onError: vi.fn() });
  await Promise.resolve();
  await vi.advanceTimersByTimeAsync(30);
  expect(run).toHaveBeenCalledOnce();
  let drained = false;
  const stopping = stop().then(() => { drained = true; });
  await Promise.resolve();
  expect(drained).toBe(false);
  release();
  await stopping;
  await vi.advanceTimersByTimeAsync(30);
  expect(run).toHaveBeenCalledOnce();
  expect(drained).toBe(true);
});
