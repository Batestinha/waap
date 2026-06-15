import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import type { PluginRuntimeContext } from '../../../platform/pluginRuntime/runtime/pluginRuntimeContext';
import type { PluginRuntimeHooks, PluginJobEvent } from '../../../platform/pluginRuntime/types';
import { parseSchedulerConfig } from './config';
import { computeNextRun } from './timeParser';
import { getSchedule, saveSchedule, type ScheduleRecord } from './scheduleStore';

const pluginId = 'official.scheduler-announcements';

export function createSchedulerHooks(context: PluginRuntimeContext): PluginRuntimeHooks {
  return {
    async onPluginJob(event) {
      return handleSchedulerJob(context, event);
    }
  };
}

async function handleSchedulerJob(context: PluginRuntimeContext, event: PluginJobEvent): Promise<PluginAction[]> {
  const config = parseSchedulerConfig(await context.configFor(event.scopeId));
  if (!config.enabled) {
    return [skipAudit(event, 'scheduler disabled')];
  }
  if (event.jobName === 'quiet-hours.lock' || event.jobName === 'quiet-hours.unlock') {
    if (!event.groupWid || !config.quietHours.enabled || !config.quietHours.lockGroup) {
      return [skipAudit(event, 'quiet hours disabled')];
    }
    return [{
      type: event.jobName === 'quiet-hours.lock' ? 'group.lockMessages' : 'group.unlockMessages',
      groupWid: event.groupWid,
      reason: 'scheduled quiet hours'
    }];
  }

  const payload = asJobPayload(event.payload);
  if (!payload.scheduleId) {
    return [skipAudit(event, 'missing scheduleId')];
  }
  const schedule = await getSchedule(context.dataStore, event.scopeId, payload.scheduleId);
  if (!schedule || !schedule.enabled) {
    return [skipAudit(event, 'schedule missing or disabled')];
  }

  const actions: PluginAction[] = [];
  if (event.jobName === 'announcement.send' && schedule.kind === 'announcement' && schedule.message) {
    actions.push({
      type: 'message.sendText',
      chatId: schedule.groupWid,
      text: schedule.message
    });
  } else if (event.jobName === 'group-lock.lock' && schedule.kind === 'group-lock') {
    actions.push({
      type: 'group.lockMessages',
      groupWid: schedule.groupWid,
      reason: schedule.reason ?? 'scheduled group lock'
    });
    if (schedule.durationSeconds && schedule.durationSeconds > 0) {
      actions.push({
        type: 'plugin.enqueueJob',
        pluginId,
        jobName: 'group-lock.unlock',
        scopeId: event.scopeId,
        runAt: new Date(Date.now() + schedule.durationSeconds * 1000),
        payload: { scheduleId: schedule.id }
      });
    }
  } else if (event.jobName === 'group-lock.unlock' && schedule.kind === 'group-lock') {
    actions.push({
      type: 'group.unlockMessages',
      groupWid: schedule.groupWid,
      reason: schedule.reason ?? 'scheduled group unlock'
    });
  } else {
    return [skipAudit(event, 'job does not match schedule kind')];
  }

  const nextRunAt = computeNextRun(schedule, event.runAt);
  if (nextRunAt) {
    const nextSchedule: ScheduleRecord = {
      ...schedule,
      nextRunAt: nextRunAt.toISOString(),
      updatedAt: new Date().toISOString()
    };
    await saveSchedule(context.dataStore, nextSchedule);
    actions.push({
      type: 'plugin.enqueueJob',
      pluginId,
      jobName: event.jobName,
      scopeId: event.scopeId,
      runAt: nextRunAt,
      payload: { scheduleId: schedule.id }
    });
  } else if (schedule.recurrence === 'once' && event.jobName !== 'group-lock.lock') {
    await saveSchedule(context.dataStore, {
      ...schedule,
      enabled: false,
      updatedAt: new Date().toISOString()
    });
  }

  actions.push({
    type: 'audit.record',
    action: 'scheduler.job.executed',
    targetJson: { pluginId, jobName: event.jobName, scheduleId: schedule.id }
  });
  return actions;
}

function asJobPayload(payload: unknown): { scheduleId?: string | undefined } {
  return payload && typeof payload === 'object' && 'scheduleId' in payload
    ? { scheduleId: typeof (payload as { scheduleId?: unknown }).scheduleId === 'string' ? (payload as { scheduleId: string }).scheduleId : undefined }
    : {};
}

function skipAudit(event: PluginJobEvent, reason: string): PluginAction {
  return {
    type: 'audit.record',
    action: 'scheduler.job.skipped',
    targetJson: { pluginId, jobName: event.jobName },
    metadataJson: { reason }
  };
}
