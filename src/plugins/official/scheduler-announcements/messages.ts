import type { MessageCatalog } from '../../../platform/i18n';

export const schedulerMessages: MessageCatalog = {
  'official.scheduler-announcements.description': 'Scheduled announcements, reminders, and group locks.',
  'official.scheduler-announcements.help.family': 'Scheduler',
  'official.scheduler-announcements.help.command': 'Manage announcements, schedules, quiet hours, and group locks.',
  'official.scheduler-announcements.created': 'Schedule created: {id}',
  'official.scheduler-announcements.updated': 'Scheduler setting updated.',
  'official.scheduler-announcements.removed': 'Schedule removed.',
  'official.scheduler-announcements.notFound': 'Schedule not found.',
  'official.scheduler-announcements.none': 'No schedules configured.',
  'official.scheduler-announcements.sent': 'Announcement action requested.',
  'official.scheduler-announcements.limitReached': 'Schedule limit reached ({limit}).',
  'official.scheduler-announcements.invalidSchedule': 'Invalid schedule.',
  'official.scheduler-announcements.usageScheduleAdd': 'Usage: /schedule add once|daily|weekly ... <message>',
  'official.scheduler-announcements.messageTooLong': 'Message exceeds {limit} characters.',
  'official.scheduler-announcements.usageAnnounceNow': 'Usage: /announce now <message>',
  'official.scheduler-announcements.usageAnnounceAt': 'Usage: /announce at <ISO-or-local-time> <message>',
  'official.scheduler-announcements.usageQuietHoursSet': 'Usage: /quiet-hours set <HH:mm> <HH:mm>',
  'official.scheduler-announcements.usageGroupLockAt': 'Usage: /group-lock at <ISO-or-local-time> <durationSeconds> [reason]',
  'official.scheduler-announcements.status': 'Scheduler enabled={enabled}, timezone={timezone}, quietHours={quietHours}.'
};
