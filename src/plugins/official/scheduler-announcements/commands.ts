import type { CommandContext } from '../../../adminBot/router/commandRouter';
import type { PluginCommandContext } from '../../../platform/pluginRuntime/types';
import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import {
  commandText,
  groupPluginCommand,
  makeId,
  parseBoolean,
  parsePositiveInteger,
  requireOfficialCommandRuntime,
  requireScopeId
} from '../shared';
import { parseSchedulerConfig } from './config';
import { listSchedules, removeSchedule, saveSchedule, updateSchedule, type ScheduleRecord } from './scheduleStore';
import { parseOneOffDate, parseScheduleSpec, parseTimeOfDay } from './timeParser';

const pluginId = 'official.scheduler-announcements';

export function registerSchedulerCommands(context: PluginCommandContext): void {
  const runtime = requireOfficialCommandRuntime(context);
  const router = context.router;

  router.register('schedule', 'add', groupPluginCommand(pluginId), async (ctx) => {
    const scopeId = requireScopeId(ctx);
    const config = parseSchedulerConfig(await runtime.configFor(scopeId));
    const existing = await listSchedules(runtime.dataStore, scopeId);
    if (existing.length >= config.limits.maxSchedulesPerScope) {
      return {
        handled: true,
        text: ctx.t('official.scheduler-announcements.limitReached', {
          limit: String(config.limits.maxSchedulesPerScope)
        })
      };
    }
    const parsed = parseScheduleSpec(ctx.command.args);
    if (!parsed.parsed) {
      return { handled: true, text: parsed.error ?? ctx.t('official.scheduler-announcements.invalidSchedule') };
    }
    const message = ctx.command.args.slice(parsed.messageStart).join(' ').trim();
    if (!message) {
      return { handled: true, text: ctx.t('official.scheduler-announcements.usageScheduleAdd') };
    }
    if (message.length > config.limits.maxMessageLength) {
      return {
        handled: true,
        text: ctx.t('official.scheduler-announcements.messageTooLong', {
          limit: String(config.limits.maxMessageLength)
        })
      };
    }
    const record = buildSchedule({
      scopeId,
      groupWid: ctx.message.chatId,
      kind: 'announcement',
      recurrence: parsed.parsed.recurrence,
      nextRunAt: parsed.parsed.nextRunAt,
      dayOfWeek: parsed.parsed.dayOfWeek,
      timeOfDay: parsed.parsed.timeOfDay,
      message
    });
    await saveSchedule(runtime.dataStore, record);
    return {
      handled: true,
      text: ctx.t('official.scheduler-announcements.created', { id: record.id }),
      pluginActions: [enqueueScheduleJob(record, 'announcement.send')]
    };
  });

  router.register('schedule', 'list', groupPluginCommand(pluginId, { mutation: 'none' }), async (ctx) => {
    const schedules = await listSchedules(runtime.dataStore, requireScopeId(ctx));
    return {
      handled: true,
      text: schedules.length === 0
        ? ctx.t('official.scheduler-announcements.none')
        : schedules.map(formatSchedule).join('\n')
    };
  });

  router.register('schedule', 'remove', groupPluginCommand(pluginId), async (ctx) => {
    const removed = await removeSchedule(runtime.dataStore, requireScopeId(ctx), ctx.command.args[0] ?? '');
    return { handled: true, text: removed ? ctx.t('official.scheduler-announcements.removed') : ctx.t('official.scheduler-announcements.notFound') };
  });

  router.register('schedule', 'pause', groupPluginCommand(pluginId), async (ctx) => setScheduleEnabled(ctx, runtime.dataStore, false));
  router.register('schedule', 'resume', groupPluginCommand(pluginId), async (ctx) => {
    const scopeId = requireScopeId(ctx);
    const record = await updateSchedule(runtime.dataStore, scopeId, ctx.command.args[0] ?? '', { enabled: true });
    return record
      ? { handled: true, text: ctx.t('official.scheduler-announcements.updated'), pluginActions: [enqueueScheduleJob(record, record.kind === 'group-lock' ? 'group-lock.lock' : 'announcement.send')] }
      : { handled: true, text: ctx.t('official.scheduler-announcements.notFound') };
  });

  router.register('announce', 'now', groupPluginCommand(pluginId, { mutation: 'none' }), async (ctx) => {
    const text = commandText(ctx);
    if (!text) {
      return { handled: true, text: ctx.t('official.scheduler-announcements.usageAnnounceNow') };
    }
    return {
      handled: true,
      text: ctx.t('official.scheduler-announcements.sent'),
      pluginActions: [{ type: 'message.sendText', chatId: ctx.message.chatId, text }]
    };
  });

  router.register('announce', 'at', groupPluginCommand(pluginId), async (ctx) => {
    const scopeId = requireScopeId(ctx);
    const parsed = parseAtArgs(ctx);
    if (!parsed.runAt) {
      return { handled: true, text: ctx.t('official.scheduler-announcements.usageAnnounceAt') };
    }
    const record = buildSchedule({
      scopeId,
      groupWid: ctx.message.chatId,
      kind: 'announcement',
      recurrence: 'once',
      nextRunAt: parsed.runAt,
      message: parsed.text
    });
    await saveSchedule(runtime.dataStore, record);
    return {
      handled: true,
      text: ctx.t('official.scheduler-announcements.created', { id: record.id }),
      pluginActions: [enqueueScheduleJob(record, 'announcement.send')]
    };
  });

  router.register('quiet-hours', 'status', groupPluginCommand(pluginId, { mutation: 'none' }), async (ctx) => {
    const config = parseSchedulerConfig(await runtime.configFor(requireScopeId(ctx)));
    return {
      handled: true,
      text: ctx.t('official.scheduler-announcements.status', {
        enabled: String(config.enabled),
        timezone: config.timezone,
        quietHours: `${config.quietHours.enabled} ${config.quietHours.start}-${config.quietHours.end}`
      })
    };
  });
  router.register('quiet-hours', 'set', groupPluginCommand(pluginId), async (ctx) => {
    const start = parseTimeOfDay(ctx.command.args[0] ?? '');
    const end = parseTimeOfDay(ctx.command.args[1] ?? '');
    if (!start || !end) {
      return { handled: true, text: ctx.t('official.scheduler-announcements.usageQuietHoursSet') };
    }
    await runtime.setConfig(requireScopeId(ctx), { quietHours: { start, end } });
    return { handled: true, text: ctx.t('official.scheduler-announcements.updated') };
  });
  router.register('quiet-hours', 'on', groupPluginCommand(pluginId), async (ctx) => setQuietHours(ctx, true));
  router.register('quiet-hours', 'off', groupPluginCommand(pluginId), async (ctx) => setQuietHours(ctx, false));

  router.register('group-lock', 'at', groupPluginCommand(pluginId, { dangerous: true }), async (ctx) => {
    const scopeId = requireScopeId(ctx);
    const parsed = parseAtArgs(ctx, 1);
    const durationSeconds = parsePositiveInteger(ctx.command.args[parsed.durationIndex]);
    if (!parsed.runAt || !durationSeconds) {
      return { handled: true, text: ctx.t('official.scheduler-announcements.usageGroupLockAt') };
    }
    const reason = ctx.command.args.slice(parsed.durationIndex + 1).join(' ').trim() || 'scheduled group lock';
    const record = buildSchedule({
      scopeId,
      groupWid: ctx.message.chatId,
      kind: 'group-lock',
      recurrence: 'once',
      nextRunAt: parsed.runAt,
      durationSeconds,
      reason
    });
    await saveSchedule(runtime.dataStore, record);
    return {
      handled: true,
      text: ctx.t('official.scheduler-announcements.created', { id: record.id }),
      pluginActions: [enqueueScheduleJob(record, 'group-lock.lock')]
    };
  });
  router.register('group-lock', 'list', groupPluginCommand(pluginId, { mutation: 'none' }), async (ctx) => {
    const locks = (await listSchedules(runtime.dataStore, requireScopeId(ctx))).filter((record) => record.kind === 'group-lock');
    return { handled: true, text: locks.length === 0 ? ctx.t('official.scheduler-announcements.none') : locks.map(formatSchedule).join('\n') };
  });
  router.register('group-lock', 'remove', groupPluginCommand(pluginId), async (ctx) => {
    const removed = await removeSchedule(runtime.dataStore, requireScopeId(ctx), ctx.command.args[0] ?? '');
    return { handled: true, text: removed ? ctx.t('official.scheduler-announcements.removed') : ctx.t('official.scheduler-announcements.notFound') };
  });

  async function setQuietHours(ctx: CommandContext, enabled: boolean) {
    await runtime.setConfig(requireScopeId(ctx), { quietHours: { enabled } });
    return { handled: true, text: ctx.t('official.scheduler-announcements.updated') };
  }
}

async function setScheduleEnabled(ctx: CommandContext, dataStore: Parameters<typeof updateSchedule>[0], enabled: boolean) {
  const record = await updateSchedule(dataStore, requireScopeId(ctx), ctx.command.args[0] ?? '', { enabled });
  return record
    ? { handled: true, text: ctx.t('official.scheduler-announcements.updated') }
    : { handled: true, text: ctx.t('official.scheduler-announcements.notFound') };
}

function buildSchedule(input: Omit<ScheduleRecord, 'id' | 'enabled' | 'nextRunAt' | 'createdAt' | 'updatedAt'> & { nextRunAt: Date }): ScheduleRecord {
  const now = new Date().toISOString();
  return {
    id: makeId('sch'),
    enabled: true,
    ...input,
    nextRunAt: input.nextRunAt.toISOString(),
    createdAt: now,
    updatedAt: now
  };
}

function enqueueScheduleJob(record: ScheduleRecord, jobName: 'announcement.send' | 'group-lock.lock'): PluginAction {
  return {
    type: 'plugin.enqueueJob',
    pluginId,
    jobName,
    scopeId: record.scopeId,
    runAt: new Date(record.nextRunAt),
    payload: { scheduleId: record.id }
  };
}

function formatSchedule(record: ScheduleRecord): string {
  return `${record.id} ${record.kind} enabled=${record.enabled} next=${record.nextRunAt} ${record.message ?? record.reason ?? ''}`.trim();
}

function parseAtArgs(ctx: CommandContext, minTextArgs = 0): { runAt?: Date | undefined; text: string; durationIndex: number } {
  const oneToken = parseOneOffDate(ctx.command.args[0] ?? '');
  if (oneToken) {
    return {
      runAt: oneToken,
      text: ctx.command.args.slice(1 + minTextArgs).join(' ').trim(),
      durationIndex: 1
    };
  }
  const twoToken = parseOneOffDate(`${ctx.command.args[0] ?? ''} ${ctx.command.args[1] ?? ''}`);
  if (twoToken) {
    return {
      runAt: twoToken,
      text: ctx.command.args.slice(2 + minTextArgs).join(' ').trim(),
      durationIndex: 2
    };
  }
  return { text: '', durationIndex: 0 };
}
