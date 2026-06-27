import type { MessageCatalog } from '../../../platform/i18n';

export const eventsMessages: MessageCatalog = {
  'official.events.description': 'Guided event polls, event subgroup lifecycle, and scoped calendar export for managed communities.',
  'official.events.disabled': 'Events are disabled for this scope.',
  'official.events.notConfigured': 'Events are not configured for this scope.',
  'official.events.startedPrivate': 'I sent you a private message to finish creating the event.',
  'official.events.started': 'Event setup started.',
  'official.events.cancelled': 'Event setup cancelled.',
  'official.events.invalid': 'Event setup is no longer valid. Start again.',
  'official.events.permissionDenied': 'You do not have permission to create this event type.',
  'official.events.scopeUnavailable': 'You are no longer present in the target managed scope for this event.',
  'official.events.pollPublished': 'Event poll published.',
  'official.events.publishFailed': 'Could not publish the event poll: {reason}',
  'official.events.flow.profile': 'What type of event?',
  'official.events.flow.confirm': 'Create this event poll?\n\n{summary}',
  'official.events.flow.confirmSummary': '{profile}\nWhen: {startsAt}',
  'official.events.flow.complete': 'Creating event poll.',
  'official.events.flow.datetimePrompt': '{prompt} (for example: 2026-07-11 09:30, tomorrow at 19:00, or 3 days from now at 18:30)',
  'official.events.flow.timePrompt': 'What time on {date}?',
  'official.events.flow.datetimeInvalid': 'I could not understand that date/time. Try an exact date like 2026-07-11 09:30 or a natural date like tomorrow at 19:00.',
  'official.events.flow.datetimePast': 'Event dates must be in the future.',
  'official.events.flow.datetimeTooFar': 'Event dates cannot be more than 2 years in the future.',
  'official.events.flow.datetimeUnsupportedLocale': 'Natural date parsing is not available for this language. Use YYYY-MM-DD HH:mm.',
  'official.events.help.family': 'Events',
  'official.events.help.command': 'Create a guided event poll and manage its lifecycle.',
  'official.events.help.status': 'Show event plugin status for this scope.'
};
