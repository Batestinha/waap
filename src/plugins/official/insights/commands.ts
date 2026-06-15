import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import type { PluginCommandContext } from '../../../platform/pluginRuntime/types';
import {
  groupPluginCommand,
  parseBoolean,
  requireOfficialCommandRuntime,
  requireScopeId
} from '../shared';
import { parseInsightsConfig } from './config';
import { getDailyInsightsRange, previousDateKeys, sumDailyInsights } from './insightsStore';
import { nextWeeklyReportRun } from './hooks';
import { renderInsightsReport } from './reportRenderer';

const pluginId = 'official.insights';

export function registerInsightsCommands(context: PluginCommandContext): void {
  const runtime = requireOfficialCommandRuntime(context);
  const router = context.router;

  router.register('stats', 'today', groupPluginCommand(pluginId, { mutation: 'none' }), async (ctx) => {
    const records = await getDailyInsightsRange(runtime.dataStore, requireScopeId(ctx), previousDateKeys(1));
    return { handled: true, text: renderInsightsReport('Today', sumDailyInsights(records)) };
  });
  router.register('stats', 'week', groupPluginCommand(pluginId, { mutation: 'none' }), async (ctx) => {
    const records = await getDailyInsightsRange(runtime.dataStore, requireScopeId(ctx), previousDateKeys(7));
    return { handled: true, text: renderInsightsReport('Last 7 days', sumDailyInsights(records)) };
  });
  router.register('stats', 'members', groupPluginCommand(pluginId, { mutation: 'none' }), async (ctx) => {
    const records = await getDailyInsightsRange(runtime.dataStore, requireScopeId(ctx), previousDateKeys(7));
    const insights = sumDailyInsights(records);
    return { handled: true, text: `Participant events: ${JSON.stringify(insights.participantEvents)}` };
  });
  router.register('stats', 'activity', groupPluginCommand(pluginId, { mutation: 'none' }), async (ctx) => {
    const records = await getDailyInsightsRange(runtime.dataStore, requireScopeId(ctx), previousDateKeys(7));
    const insights = sumDailyInsights(records);
    return { handled: true, text: `Messages=${insights.messageCount} commands=${insights.commandLikeCount}` };
  });
  router.register('stats', 'links', groupPluginCommand(pluginId, { mutation: 'none' }), async (ctx) => {
    const records = await getDailyInsightsRange(runtime.dataStore, requireScopeId(ctx), previousDateKeys(7));
    const insights = sumDailyInsights(records);
    return { handled: true, text: `Links=${insights.linkCount} linkMessages=${insights.linkMessageCount}` };
  });
  router.register('stats', 'media', groupPluginCommand(pluginId, { mutation: 'none' }), async (ctx) => {
    const records = await getDailyInsightsRange(runtime.dataStore, requireScopeId(ctx), previousDateKeys(7));
    const insights = sumDailyInsights(records);
    return { handled: true, text: `Media=${insights.mediaCount} forwarded=${insights.forwardedCount}` };
  });
  router.register('stats', 'moderation', groupPluginCommand(pluginId, { mutation: 'none' }), async (ctx) => ({
    handled: true,
    text: ctx.t('official.insights.moderationUnavailable')
  }));

  router.register('report', 'weekly', groupPluginCommand(pluginId), async (ctx) => {
    const scopeId = requireScopeId(ctx);
    const setting = parseBoolean(ctx.command.args[0]);
    if (setting === undefined) {
      const config = parseInsightsConfig(await runtime.configFor(scopeId));
      return {
        handled: true,
        text: ctx.t('official.insights.status', {
          weeklyEnabled: String(config.reports.weeklyEnabled),
          weeklyDay: config.reports.weeklyDay,
          weeklyTime: config.reports.weeklyTime
        })
      };
    }
    await runtime.setConfig(scopeId, { reports: { weeklyEnabled: setting } });
    const actions: PluginAction[] = setting
      ? [{
          type: 'plugin.enqueueJob',
          pluginId,
          jobName: 'weekly.report',
          scopeId,
          runAt: nextWeeklyReportRun('mon', '09:00'),
          payload: {}
        }]
      : [];
    return { handled: true, text: ctx.t('official.insights.updated'), pluginActions: actions };
  });

  router.register('report', 'send-now', groupPluginCommand(pluginId, { mutation: 'none' }), async (ctx) => {
    const records = await getDailyInsightsRange(runtime.dataStore, requireScopeId(ctx), previousDateKeys(7));
    const report = renderInsightsReport('Last 7 days', sumDailyInsights(records));
    return {
      handled: true,
      text: 'Report action requested.',
      pluginActions: [{ type: 'message.sendText', chatId: ctx.message.chatId, text: report }]
    };
  });
}
