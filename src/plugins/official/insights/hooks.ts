import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import type { PluginRuntimeContext } from '../../../platform/pluginRuntime/runtime/pluginRuntimeContext';
import type { PluginRuntimeHooks, PluginJobEvent } from '../../../platform/pluginRuntime/types';
import { parseInsightsConfig } from './config';
import {
  getDailyInsightsRange,
  incrementMessageInsights,
  incrementParticipantInsights,
  previousDateKeys,
  sumDailyInsights
} from './insightsStore';
import { renderInsightsReport } from './reportRenderer';

const pluginId = 'official.insights';

export function createInsightsHooks(context: PluginRuntimeContext): PluginRuntimeHooks {
  return {
    async onMessage(event) {
      const config = parseInsightsConfig(await context.configFor(event.scopeId, event.actorWid));
      if (!config.enabled || !config.collect.messages) {
        return;
      }
      await incrementMessageInsights({
        dataStore: context.dataStore,
        scopeId: event.scopeId,
        actorWid: event.actorWid,
        hashUserIds: config.privacy.hashUserIds,
        perUserActivity: config.collect.perUserActivity,
        isCommandLike: event.isCommandLike,
        linkCount: event.message.links.length,
        hasMedia: Boolean(event.message.mediaMimeType || event.message.hasMedia),
        isForwarded: Boolean(event.message.isForwarded),
        now: event.receivedAt
      });
    },
    async onParticipantChange(event) {
      const config = parseInsightsConfig(await context.configFor(event.scopeId, event.actorWid));
      if (!config.enabled || !config.collect.participants) {
        return;
      }
      await incrementParticipantInsights({
        dataStore: context.dataStore,
        scopeId: event.scopeId,
        action: event.action,
        now: event.receivedAt
      });
    },
    async onPluginJob(event) {
      return handleInsightsJob(context, event);
    }
  };
}

async function handleInsightsJob(context: PluginRuntimeContext, event: PluginJobEvent): Promise<PluginAction[]> {
  if (event.jobName !== 'weekly.report') {
    return [];
  }
  const config = parseInsightsConfig(await context.configFor(event.scopeId));
  if (!config.enabled || !config.reports.weeklyEnabled) {
    return [{
      type: 'audit.record',
      action: 'insights.report.skipped',
      targetJson: { pluginId, jobName: event.jobName },
      metadataJson: { reason: 'weekly reports disabled' }
    }];
  }
  const records = await getDailyInsightsRange(context.dataStore, event.scopeId, previousDateKeys(7, event.runAt));
  const t = await context.i18n.translatorForIdentity(event.groupWid ?? event.scopeId, event.scopeId);
  const report = renderInsightsReport(t('official.insights.title.weekly'), sumDailyInsights(records), t);
  const actions: PluginAction[] = [];
  if (event.groupWid) {
    actions.push({
      type: 'message.sendText',
      chatId: event.groupWid,
      text: report
    });
  }
  actions.push({
    type: 'plugin.enqueueJob',
    pluginId,
    jobName: 'weekly.report',
    scopeId: event.scopeId,
    runAt: nextWeeklyReportRun(config.reports.weeklyDay, config.reports.weeklyTime, event.runAt),
    payload: {}
  });
  return actions;
}

export function nextWeeklyReportRun(day: string, time: string, after = new Date()): Date {
  const weekdays = ['sun', 'mon', 'tue', 'wed', 'thu', 'fri', 'sat'];
  const targetDay = weekdays.includes(day.slice(0, 3).toLowerCase()) ? weekdays.indexOf(day.slice(0, 3).toLowerCase()) : 1;
  const timeMatch = time.match(/^([01]\d|2[0-3]):([0-5]\d)$/);
  const hour = timeMatch ? Number(timeMatch[1]) : 9;
  const minute = timeMatch ? Number(timeMatch[2]) : 0;
  const next = new Date(after);
  next.setSeconds(0, 0);
  next.setHours(hour, minute, 0, 0);
  const daysAhead = (targetDay - next.getDay() + 7) % 7;
  next.setDate(next.getDate() + daysAhead);
  if (next.getTime() <= after.getTime()) {
    next.setDate(next.getDate() + 7);
  }
  return next;
}
