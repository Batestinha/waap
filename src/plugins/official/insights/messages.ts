import type { MessageCatalog } from '../../../platform/i18n';

export const insightsMessages: MessageCatalog = {
  'official.insights.description': 'Lightweight group activity analytics and text reports.',
  'official.insights.help.family': 'Insights',
  'official.insights.help.command': 'View activity statistics and manage weekly text reports.',
  'official.insights.updated': 'Insights setting updated.',
  'official.insights.status': 'Weekly reports enabled={weeklyEnabled}, day={weeklyDay}, time={weeklyTime}.',
  'official.insights.noData': 'No insights data is available for that period.',
  'official.insights.moderationUnavailable': 'Moderation audit aggregation is not enabled yet.',
  'official.insights.title.today': 'Today',
  'official.insights.title.week': 'Last 7 days',
  'official.insights.title.weekly': 'Weekly group insights',
  'official.insights.report.messages': 'Messages: {count}',
  'official.insights.report.commands': 'Commands: {count}',
  'official.insights.report.links': 'Links: {links} in {messages} messages',
  'official.insights.report.media': 'Media: {count}',
  'official.insights.report.forwarded': 'Forwarded: {count}',
  'official.insights.report.participantEvents': 'Participant events: {summary}',
  'official.insights.report.none': 'none',
  'official.insights.stats.participantEvents': 'Participant events: {events}',
  'official.insights.stats.activity': 'Messages={messages} commands={commands}',
  'official.insights.stats.links': 'Links={links} linkMessages={linkMessages}',
  'official.insights.stats.media': 'Media={media} forwarded={forwarded}',
  'official.insights.reportRequested': 'Report action requested.'
};
