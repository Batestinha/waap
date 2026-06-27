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
  'official.events.flow.complete': 'Creating event poll.',
  'official.events.help.family': 'Events',
  'official.events.help.command': 'Create a guided event poll and manage its lifecycle.',
  'official.events.help.status': 'Show event plugin status for this scope.'
};
