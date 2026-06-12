import { describe, expect, it } from 'vitest';
import { schedulerAnnouncementsPlugin } from '../../../../src/platform/plugins/official/scheduler-announcements';
import { createSchedulerHooks } from '../../../../src/platform/plugins/official/scheduler-announcements/hooks';
import { schedulerManifest } from '../../../../src/platform/plugins/official/scheduler-announcements/manifest';
import { getSchedule, listSchedules, saveSchedule, type ScheduleRecord } from '../../../../src/platform/plugins/official/scheduler-announcements/scheduleStore';
import { nextDailyRun, nextWeeklyRun, parseOneOffDate, parseScheduleSpec } from '../../../../src/platform/plugins/official/scheduler-announcements/timeParser';
import { commandHarness, MemoryPluginDataStore, runtimeContext } from './testUtils';

describe('official.scheduler-announcements', () => {
  it('parses one-off, daily, and weekly schedules', () => {
    const now = new Date('2026-06-12T12:00:00Z');

    expect(parseOneOffDate('2026-06-12T15:00:00Z', now)?.toISOString()).toBe('2026-06-12T15:00:00.000Z');
    expect(parseScheduleSpec(['daily', '09:00', 'hello'], now)).toMatchObject({
      parsed: { recurrence: 'daily', timeOfDay: '09:00' },
      messageStart: 2
    });
    expect(parseScheduleSpec(['weekly', 'mon', '18:30', 'hello'], now)).toMatchObject({
      parsed: { recurrence: 'weekly', dayOfWeek: 'mon', timeOfDay: '18:30' },
      messageStart: 3
    });
  });

  it('calculates next daily and weekly runs', () => {
    const sameDay = nextDailyRun('09:00', new Date(2026, 5, 12, 8, 0, 0));
    const nextDay = nextDailyRun('09:00', new Date(2026, 5, 12, 10, 0, 0));
    const nextWeek = nextWeeklyRun('mon', '09:00', new Date(2026, 5, 12, 12, 0, 0));

    expect(sameDay.getDate()).toBe(12);
    expect(sameDay.getHours()).toBe(9);
    expect(nextDay.getDate()).toBe(13);
    expect(nextDay.getHours()).toBe(9);
    expect(nextWeek.getDay()).toBe(1);
    expect(nextWeek.getHours()).toBe(9);
  });

  it('creates one-off announcement schedules through commands', async () => {
    const harness = commandHarness(schedulerAnnouncementsPlugin, { enabled: true });

    const result = await harness.run('/schedule add once 2099-01-01T00:00:00Z Happy new year');
    const schedules = await listSchedules(harness.dataStore, 'scope-1');

    expect(result.pluginActions).toEqual([expect.objectContaining({ type: 'plugin.enqueueJob', jobName: 'announcement.send' })]);
    expect(schedules).toHaveLength(1);
    expect(schedules[0]).toMatchObject({ kind: 'announcement', message: 'Happy new year' });
  });

  it('skips disabled schedules', async () => {
    const dataStore = new MemoryPluginDataStore();
    await saveSchedule(dataStore, schedule({ enabled: false }));
    const hooks = createSchedulerHooks(runtimeContext({
      pluginId: schedulerManifest.pluginId,
      manifest: schedulerManifest,
      dataStore,
      config: { enabled: true }
    }));

    const actions = await hooks.onPluginJob?.({
      pluginId: schedulerManifest.pluginId,
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date(),
      jobName: 'announcement.send',
      payload: { scheduleId: 'sch-1' },
      runAt: new Date()
    });

    expect(actions).toEqual([expect.objectContaining({ type: 'audit.record', action: 'scheduler.job.skipped' })]);
  });

  it('sends and reschedules recurring announcement jobs', async () => {
    const dataStore = new MemoryPluginDataStore();
    await saveSchedule(dataStore, schedule({
      recurrence: 'daily',
      timeOfDay: '09:00',
      message: 'Daily update'
    }));
    const hooks = createSchedulerHooks(runtimeContext({
      pluginId: schedulerManifest.pluginId,
      manifest: schedulerManifest,
      dataStore,
      config: { enabled: true }
    }));

    const actions = await hooks.onPluginJob?.({
      pluginId: schedulerManifest.pluginId,
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date(),
      jobName: 'announcement.send',
      payload: { scheduleId: 'sch-1' },
      runAt: new Date('2026-06-12T09:00:00Z')
    });

    expect(actions).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'message.sendText', text: 'Daily update' }),
      expect.objectContaining({ type: 'plugin.enqueueJob', jobName: 'announcement.send' })
    ]));
    await expect(getSchedule(dataStore, 'scope-1', 'sch-1'))
      .resolves.toMatchObject({ nextRunAt: nextDailyRun('09:00', new Date('2026-06-12T09:00:00Z')).toISOString() });
  });

  it('generates group lock and unlock actions', async () => {
    const dataStore = new MemoryPluginDataStore();
    await saveSchedule(dataStore, schedule({ kind: 'group-lock', message: undefined, durationSeconds: 60, reason: 'maintenance' }));
    const hooks = createSchedulerHooks(runtimeContext({
      pluginId: schedulerManifest.pluginId,
      manifest: schedulerManifest,
      dataStore,
      config: { enabled: true }
    }));

    const lockActions = await hooks.onPluginJob?.({
      pluginId: schedulerManifest.pluginId,
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date(),
      jobName: 'group-lock.lock',
      payload: { scheduleId: 'sch-1' },
      runAt: new Date()
    });
    const unlockActions = await hooks.onPluginJob?.({
      pluginId: schedulerManifest.pluginId,
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE',
      receivedAt: new Date(),
      jobName: 'group-lock.unlock',
      payload: { scheduleId: 'sch-1' },
      runAt: new Date()
    });

    expect(lockActions).toEqual(expect.arrayContaining([
      expect.objectContaining({ type: 'group.lockMessages' }),
      expect.objectContaining({ type: 'plugin.enqueueJob', jobName: 'group-lock.unlock' })
    ]));
    expect(unlockActions).toContainEqual(expect.objectContaining({ type: 'group.unlockMessages' }));
  });

  it('enforces max schedule limits in commands', async () => {
    const harness = commandHarness(schedulerAnnouncementsPlugin, {
      enabled: true,
      limits: { maxSchedulesPerScope: 1 }
    });
    await saveSchedule(harness.dataStore, schedule());

    const result = await harness.run('/schedule add once 2099-01-01T00:00:00Z Another message');

    expect(result.text).toContain('Schedule limit reached');
  });
});

function schedule(overrides: Partial<ScheduleRecord> = {}): ScheduleRecord {
  return {
    id: 'sch-1',
    scopeId: 'scope-1',
    groupWid: 'group@g.us',
    kind: 'announcement',
    enabled: true,
    recurrence: 'once',
    nextRunAt: '2099-01-01T00:00:00.000Z',
    message: 'Scheduled message',
    createdAt: '2026-06-12T12:00:00.000Z',
    updatedAt: '2026-06-12T12:00:00.000Z',
    ...overrides
  };
}
