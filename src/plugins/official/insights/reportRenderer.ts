import type { TranslateFn } from '../../../platform/i18n';
import type { DailyInsights } from './insightsStore';

export function renderInsightsReport(title: string, insights: DailyInsights, t: TranslateFn): string {
  const participantSummary = Object.entries(insights.participantEvents)
    .filter(([, count]) => count > 0)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([action, count]) => `${action}=${count}`)
    .join(', ') || t('official.insights.report.none');

  return [
    title,
    t('official.insights.report.messages', { count: insights.messageCount }),
    t('official.insights.report.commands', { count: insights.commandLikeCount }),
    t('official.insights.report.links', {
      links: insights.linkCount,
      messages: insights.linkMessageCount
    }),
    t('official.insights.report.media', { count: insights.mediaCount }),
    t('official.insights.report.forwarded', { count: insights.forwardedCount }),
    t('official.insights.report.participantEvents', { summary: participantSummary })
  ].join('\n');
}
