import type { DailyInsights } from './insightsStore';

export function renderInsightsReport(title: string, insights: DailyInsights): string {
  const participantSummary = Object.entries(insights.participantEvents)
    .filter(([, count]) => count > 0)
    .sort(([left], [right]) => left.localeCompare(right))
    .map(([action, count]) => `${action}=${count}`)
    .join(', ') || 'none';

  return [
    title,
    `Messages: ${insights.messageCount}`,
    `Commands: ${insights.commandLikeCount}`,
    `Links: ${insights.linkCount} in ${insights.linkMessageCount} messages`,
    `Media: ${insights.mediaCount}`,
    `Forwarded: ${insights.forwardedCount}`,
    `Participant events: ${participantSummary}`
  ].join('\n');
}
