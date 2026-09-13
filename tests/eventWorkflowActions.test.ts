import { afterEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { createPluginDatabaseRegistry, migratePluginDatabases, type PluginDatabaseRegistry } from '../src/platform/pluginRuntime/runtime/pluginDatabase';
import type { PluginServiceRegistrationContext } from '../src/platform/pluginRuntime/types';
import type { WorkflowActionResult, PreparedAction } from '../src/platform/workflows/contracts';
import { I18nService } from '../src/platform/i18n';
import { parseEventsConfig } from '../.cache/official-plugin-tests/community-events/src/config';
import { eventsDatabases, eventsManifest } from '../.cache/official-plugin-tests/community-events/src/manifest';
import { registerEventWorkflowServices } from '../.cache/official-plugin-tests/community-events/src/workflowActions';
import { EVENT_WORKFLOW_SERVICE_ID } from '../.cache/official-plugin-tests/community-events/src/workflowActionApi';
import { eventsDatabase, getEvent, insertEvent } from '../.cache/official-plugin-tests/community-events/src/store';
import { materializeEventLifecycle } from '../.cache/official-plugin-tests/community-events/src/materialize';
import { eventFlowAnswersFromRaw } from '../.cache/official-plugin-tests/community-events/src/flow';
import { eventProfileQuestionSchemaRevision } from '../.cache/official-plugin-tests/community-events/src/profileRevision';
import { MemoryPluginDataStore } from './platform/plugins/official/testUtils';
import { MemoryPluginEphemeralStore } from '../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import { identityAddressResolution } from './identityAddressTestDouble';
import { enqueuePluginJob } from '../src/platform/jobs/queue';
import { officialPluginInstallation } from './officialPluginInstallationsFixture';

const cleanup: { root: string; registry: PluginDatabaseRegistry }[] = [];
afterEach(async () => {
  for (const { root, registry } of cleanup.splice(0)) {
    registry.closeAll();
    if (!path.resolve(root).startsWith(path.join(os.tmpdir(), 'event-workflow-'))) throw new Error('Unexpected test directory');
    await rm(root, { recursive: true, force: true });
  }
});

async function fixture() {
  const root = await mkdtemp(path.join(os.tmpdir(), 'event-workflow-'));
  const options = { rootDir: root, whatsAppAccountId: 'account', pluginId: eventsManifest.pluginId, declarations: eventsDatabases, packageDir: officialPluginInstallation(eventsManifest.pluginId).installedPath };
  await migratePluginDatabases(options);
  const registry = createPluginDatabaseRegistry(options);
  cleanup.push({ root, registry });
  const base = parseEventsConfig({ enabled: true });
  const profile = base.eventProfiles[0]!;
  const config = parseEventsConfig({ ...base, eventProfiles: [{ ...profile,
    eventEditAnnouncement: { ...profile.eventEditAnnouncement, enabled: false },
    location: { source: 'fixed', label: 'Sintra', latitude: 38.8, longitude: -9.4, timezone: 'Europe/Lisbon' }
  }] });
  const selected = config.eventProfiles[0]!;
  const location = { source: 'fixed' as const, displayLabel: 'Sintra', resolvedLabel: 'Sintra', latitude: 38.8, longitude: -9.4, timezone: 'Europe/Lisbon' };
  const answers = eventFlowAnswersFromRaw({ profile: selected, answers: { place: 'Sintra', startDate: '2027-03-08', startTime: '10:00', style: 'Bouldering' }, timezone: 'Europe/Lisbon', locale: 'en' })!;
  const materialized = materializeEventLifecycle({ profile: selected, answers, timezone: 'Europe/Lisbon', creatorDisplayName: 'Requester', eventLocation: location });
  const db = eventsDatabase(registry);
  const actor = identityAddressResolution('requester@c.us');
  insertEvent(db, { ...materialized, id: 'event', scopeId: 'scope', profileId: selected.id, profileRevision: eventProfileQuestionSchemaRevision(selected), profileLabel: selected.label,
    origin: 'created', eventStatus: 'active', groupLifecycleStatus: 'poll_closed', calendarStatus: 'included', calendarId: null, calendarOwnershipStatus: 'none',
    actorIdentityId: actor.identityId, actorWid: actor.canonicalWid, actorLabel: 'Requester', timezone: 'Europe/Lisbon',
    startsAt: materialized.startsAt.toISOString(), endsAt: materialized.endsAt.toISOString(), lifecycleCompleteAt: materialized.lifecycleCompleteAt.toISOString(),
    closeAt: materialized.closeAt.toISOString(), cleanupAt: materialized.cleanupAt.toISOString(), createdAt: '2026-09-01T10:00:00Z', updatedAt: '2026-09-01T10:00:00Z' });
  const i18n = new I18nService();
  i18n.registerDefaultCatalog('en', eventsManifest.messageNamespace, eventsManifest.defaultMessages);
  const sender = { sendText: vi.fn(async () => ({ messageId: 'message' })), deleteMessage: vi.fn(), setGroupSubject: vi.fn(async () => undefined) };
  const queue = { add: vi.fn(async () => undefined) } as never;
  const context = {
    pluginId: eventsManifest.pluginId, manifest: eventsManifest, config: { MEDIA_STORAGE_DIR: root } as never,
    flowEngine: {} as never, dataStore: new MemoryPluginDataStore(), ephemeralStore: new MemoryPluginEphemeralStore(eventsManifest.pluginId), databases: registry,
    logger: {} as never, audit: { record: vi.fn(async () => undefined) }, queue,
    enqueuePluginJob: (input) => enqueuePluginJob(queue, { ...input, pluginId: eventsManifest.pluginId }),
    i18n, configFor: async () => config, setConfig: async () => undefined, enabledFor: async () => true,
    resolveStableIdentityById: async () => actor, explainPermission: vi.fn(async () => ({ allowed: false, reasons: [] })),
    platform: { transport: {} as never, workflowTransport: sender }
  } satisfies PluginServiceRegistrationContext;
  const methods = registerEventWorkflowServices(context)[0]!.methods;
  const invoke = async <T>(name: string, input: unknown, overrides = {}) => {
    const method = methods.find((method) => method.name === name)!;
    return method.handler(method.inputSchema.parse(input), { callerPluginId: 'official.poll-assistant', providerPluginId: eventsManifest.pluginId,
      serviceId: EVENT_WORKFLOW_SERVICE_ID, method: name, scopeId: 'scope', actorIdentityId: actor.identityId, ...overrides }) as Promise<T>;
  };
  return { db, invoke, context, actor, sender };
}

describe('declared event actions', () => {
  it('discovers every profile question and the editor span fields', async () => {
    const f = await fixture();
    const metadata = await f.invoke<{ fields: { key: string }[]; inputSchema: unknown }>('editDescribe', { input: { eventId: 'event' } });
    expect(metadata.fields.map((field) => field.key)).toEqual(['place', 'startDate', 'startTime', 'style']);
    expect(metadata.inputSchema).toMatchObject({ properties: { patch: { properties: { spanKind: {}, endLocalDate: {}, endLocalTime: {}, location: {} } } } });
  });

  it('validates every poll-option mapping before saving its consequences', async () => {
    const f = await fixture();
    await expect(f.invoke('editPrepare', { input: { eventId: 'event', patch: { answers: {} } }, bindings: [{
      inputPath: ['patch', 'answers', 'startTime'], source: { kind: 'result', path: ['winner'] }, mapping: [{ from: 'early', to: '09:00' }, { from: 'late', to: 'not a time' }]
    }] })).rejects.toThrow('valid event');
    const prepared = await f.invoke<PreparedAction>('editPrepare', { input: { eventId: 'event', patch: { answers: {} } }, bindings: [{
      inputPath: ['patch', 'answers', 'startTime'], source: { kind: 'result', path: ['winner'] }, mapping: [{ from: 'early', to: '09:00' }, { from: 'late', to: '11:00' }]
    }] });
    expect(prepared.summary).toContain('09:00');
    expect(prepared.summary).toContain('11:00');
    expect(getEvent(f.db, 'event')?.localTime).toBe('10:00');
  });

  it('applies an arbitrary editor field through the domain operation and never applies it twice', async () => {
    const f = await fixture();
    const input = { eventId: 'event', patch: { answers: { style: 'Sport climbing' } } };
    const prepared = await f.invoke<PreparedAction>('editPrepare', { input });
    const request = { input, guard: prepared.guard, operationId: 'operation', predecessors: {} };
    const first = await f.invoke<WorkflowActionResult>('editExecute', request);
    expect(['pending', 'completed']).toContain(first.status);
    expect(getEvent(f.db, 'event')?.answers.style).toBe('Sport climbing');
    const revision = getEvent(f.db, 'event')!.updatedAt;
    await f.invoke('editExecute', request);
    expect(getEvent(f.db, 'event')!.updatedAt).toBe(revision);
    expect(f.db.all('SELECT * FROM event_workflow_operations')).toHaveLength(1);
  });

  it('blocks an intervening edit to an affected field', async () => {
    const f = await fixture();
    const input = { eventId: 'event', patch: { answers: { style: 'Sport climbing' } } };
    const prepared = await f.invoke<PreparedAction>('editPrepare', { input });
    const event = getEvent(f.db, 'event')!;
    f.db.run('UPDATE event_records SET answers_json = ?, updated_at = ? WHERE id = ?', JSON.stringify({ ...event.answers, style: 'Trad climbing' }), '2026-09-12T12:00:00Z', 'event');
    const result = await f.invoke<WorkflowActionResult>('editExecute', { input, guard: prepared.guard, operationId: 'conflict', predecessors: {} });
    expect(result.status).toBe('blocked');
    expect(getEvent(f.db, 'event')?.answers.style).toBe('Trad climbing');
  });

  it('rejects targets outside the requester scope and changed permissions', async () => {
    const f = await fixture();
    await expect(f.invoke('editPrepare', { input: { eventId: 'event', patch: { answers: { style: 'Sport' } } } }, { scopeId: 'other' })).rejects.toThrow('unavailable');
    const input = { eventId: 'event', calendarDisposition: 'hidden', deleteAnnouncementMessages: true };
    f.db.run('UPDATE event_records SET actor_identity_id = ? WHERE id = ?', 'another-creator', 'event');
    f.context.explainPermission.mockResolvedValue({ allowed: true, reasons: [] });
    const prepared = await f.invoke<PreparedAction>('cancelPrepare', { input });
    f.context.explainPermission.mockResolvedValue({ allowed: false, reasons: [] });
    await expect(f.invoke('cancelExecute', { input, guard: prepared.guard, operationId: 'denied', predecessors: {} })).rejects.toThrow('permission');
  });

  it('does not let an unrelated predecessor hide a conflicting organizer edit', async () => {
    const f = await fixture();
    const time = { eventId: 'event', patch: { answers: { startTime: '11:00' } } };
    const style = { eventId: 'event', patch: { answers: { style: 'Sport climbing' } } };
    const timePreview = await f.invoke<PreparedAction>('editPrepare', { input: time });
    const stylePreview = await f.invoke<PreparedAction>('editPrepare', { input: style });
    const before = getEvent(f.db, 'event')!;
    f.db.run('UPDATE event_records SET answers_json = ?, updated_at = ? WHERE id = ?', JSON.stringify({ ...before.answers, style: 'Trad climbing' }), '2026-09-12T12:00:00Z', 'event');
    await f.invoke('editExecute', { input: time, guard: timePreview.guard, operationId: 'time', predecessors: {} });
    const first = await f.invoke<WorkflowActionResult>('editInspect', { operationId: 'time' });
    expect(first.status).toBe('completed');
    const second = await f.invoke<WorkflowActionResult>('editExecute', { input: style, guard: stylePreview.guard, operationId: 'style', predecessors: { time: first.status === 'completed' ? first.output : {} } });
    expect(second.status).toBe('blocked');
    expect(getEvent(f.db, 'event')?.answers.style).toBe('Trad climbing');
  });

  it('allows a dependent edit of the exact field changed by its approved predecessor', async () => {
    const f = await fixture();
    const firstInput = { eventId: 'event', patch: { answers: { style: 'Sport climbing' } } };
    const secondInput = { eventId: 'event', patch: { answers: { style: 'Trad climbing' } } };
    const firstPreview = await f.invoke<PreparedAction>('editPrepare', { input: firstInput });
    const secondPreview = await f.invoke<PreparedAction>('editPrepare', { input: secondInput });
    await f.invoke('editExecute', { input: firstInput, guard: firstPreview.guard, operationId: 'one', predecessors: {} });
    const first = await f.invoke<WorkflowActionResult>('editInspect', { operationId: 'one' });
    expect(first.status).toBe('completed');
    const second = await f.invoke<WorkflowActionResult>('editExecute', { input: secondInput, guard: secondPreview.guard, operationId: 'two', predecessors: { one: first.status === 'completed' ? first.output : {} } });
    expect(['completed', 'pending']).toContain(second.status);
    expect(getEvent(f.db, 'event')?.answers.style).toBe('Trad climbing');
  });
});
