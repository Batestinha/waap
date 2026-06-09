import type { CommandRouter } from '../../router/commandRouter';
import type { FlowEngine } from '../../flows/flowEngine';
import type { CalendarService } from '../../calendar/calendarService';
import type { PermissionManager } from '../permissionManager/permissionManager';
import type { EventManager } from './eventManager';
import { buildEventPlanFlow } from './eventPlannerFlow';

function parseEventCreate(rawArgs: string) {
  const parts = rawArgs
    .replace(/^create\s*/, '')
    .split('|')
    .map((part) => part.trim());
  if (parts.length < 3 || !parts[0] || !parts[1]) {
    return null;
  }
  return {
    title: parts[0],
    startsAt: new Date(parts[1]),
    endsAt: parts[2] ? new Date(parts[2]) : undefined,
    timezone: parts[3] || 'UTC',
    location: parts[4] || undefined
  };
}

export function registerEventCommands(input: {
  router: CommandRouter;
  events: EventManager;
  calendar: CalendarService;
  permissions: PermissionManager;
  flowEngine?: FlowEngine | undefined;
}): void {
  input.router.register('event', 'plan', {
    plane: 'group_operation',
    interaction: 'group_ack_private_continuation',
    requiredAccessPlane: 'group_member',
    featureId: 'events.core',
    permission: 'event.create',
    help: {
      family: 'Events',
      familyOrder: 90,
      order: 10,
      usage: '/event plan',
      description: 'Start a private event-planning flow for this group.'
    }
  }, async ({ message, scopeId }) => {
    if (!input.flowEngine) {
      return { handled: true, text: 'Flow engine is not available.' };
    }
    await input.flowEngine.startFlow({
      definition: buildEventPlanFlow(),
      message,
      scopeId,
      conversationChatId: message.senderWid,
      conversationContext: 'private'
    });
    return { handled: true, text: 'I sent you a private message to continue event planning.' };
  });

  input.router.register('event', 'create', {
    plane: 'group_operation',
    interaction: 'group_same_chat',
    requiredAccessPlane: 'group_admin',
    featureId: 'events.core',
    permission: 'event.create',
    help: {
      family: 'Events',
      familyOrder: 90,
      order: 20,
      usage: '/event create Title | startsAt | endsAt | timezone | location',
      description: 'Create an event directly.'
    }
  }, async ({ message, command, scopeId }) => {
    const parsed = parseEventCreate(command.rawArgs);
    if (!parsed || Number.isNaN(parsed.startsAt.getTime())) {
      return { handled: true, text: 'Usage: /event create Title | 2026-06-09T18:00:00Z | 2026-06-09T19:00:00Z | UTC | Location' };
    }
    const eventId = await input.events.createEvent({
      actorWid: message.senderWid,
      scopeId,
      title: parsed.title,
      startsAt: parsed.startsAt,
      endsAt: parsed.endsAt,
      timezone: parsed.timezone,
      location: parsed.location
    });
    return { handled: true, text: `Event created: ${eventId}` };
  });

  input.router.register('event', 'list', {
    plane: 'group_operation',
    interaction: 'group_same_chat',
    requiredAccessPlane: 'group_member',
    featureId: 'events.core',
    help: {
      family: 'Events',
      familyOrder: 90,
      order: 30,
      usage: '/event list',
      description: 'List events for the current scope.'
    }
  }, async ({ scopeId }) => {
    const events = await input.events.listEvents(scopeId);
    return {
      handled: true,
      text: events.length > 0 ? events.map((event) => `${event.id} ${event.startsAt.toISOString()} ${event.title}`).join('\n') : 'No events found.'
    };
  });

  input.router.register('event', 'cancel', {
    plane: 'group_operation',
    interaction: 'group_same_chat',
    requiredAccessPlane: 'group_admin',
    featureId: 'events.core',
    permission: 'event.cancel',
    dangerous: true,
    help: {
      family: 'Events',
      familyOrder: 90,
      order: 40,
      usage: '/event cancel eventId',
      description: 'Cancel an event.'
    }
  }, async ({ message, command }) => {
    const eventId = command.args[0];
    if (!eventId) {
      return { handled: true, text: 'Usage: /event cancel eventId' };
    }
    await input.events.cancelEvent(eventId, message.senderWid);
    return { handled: true, text: `Event cancelled: ${eventId}` };
  });

  input.router.register('event', 'calendar', {
    plane: 'group_operation',
    interaction: 'group_same_chat',
    requiredAccessPlane: 'group_member',
    featureId: 'events.core',
    permission: 'event.export_ics',
    help: {
      family: 'Events',
      familyOrder: 90,
      order: 50,
      usage: '/event calendar',
      description: 'Create or fetch the calendar feed for this scope.'
    }
  }, async ({ message, scopeId }) => {
    const effectiveScopeId = scopeId ?? (await input.permissions.ensureGlobalScope(message.senderWid));
    const feed = await input.calendar.createScopeFeed(effectiveScopeId);
    return { handled: true, text: `Calendar feed created:\n${feed.url}` };
  });

  input.router.register('event', 'export-ics', {
    plane: 'group_operation',
    interaction: 'group_same_chat',
    requiredAccessPlane: 'group_member',
    featureId: 'events.core',
    permission: 'event.export_ics',
    help: {
      family: 'Events',
      familyOrder: 90,
      order: 60,
      usage: '/event export-ics',
      description: 'Return the ICS subscription feed.'
    }
  }, async ({ message, scopeId }) => {
    const effectiveScopeId = scopeId ?? (await input.permissions.ensureGlobalScope(message.senderWid));
    const feed = await input.calendar.createScopeFeed(effectiveScopeId);
    return { handled: true, text: `Subscribe to this ICS feed:\n${feed.url}` };
  });
}
