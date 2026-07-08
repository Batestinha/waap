import type { CommandMetadata, CommandTargetSpec } from '../../../adminBot/router/commandMetadata';
import type { CommandContext } from '../../../adminBot/router/commandRouter';
import type { PluginCommandContext } from '../../../platform/pluginRuntime/types';
import { requireOfficialCommandRuntime, requireScopeId } from '../shared';
import { eventProfilePermission, localizeDefaultEventProfiles, parseEventsConfig, type EventProfile, type EventsConfig } from './config';
import {
  calendarDescription,
  calendarLocation,
  createEventFlowDefinition,
  eventConfirmPurpose,
  eventFlowAnswers,
  eventFlowConfirmed,
  eventInitialFlowData,
  eventFlowSelectedProfileId,
  renderEventTemplate,
  selectedOptionLabels,
  type EventFlowPrefill
} from './flow';
import { appendScopeEventJsonLog } from './log';
import { EVENTS_JOBS, EVENTS_PLUGIN_ID } from './manifest';
import { eventsDatabase, insertEvent, newEventId, type StoredEventPollOption, type StoredEventResponseClass } from './store';

const CHAT_TARGET: CommandTargetSpec = {
  kind: 'group',
  name: 'chat',
  flag: 'chat',
  position: 0
};

const SCOPE_TARGET: CommandTargetSpec = {
  kind: 'scope',
  flag: ['scope', 'scope-id'],
  fallback: 'current_scope'
};

interface EventDraft {
  flowSessionId: string;
  flowType: string;
  scopeId: string;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  chatId: string;
  actorWid: string;
  actorAliases?: string[] | undefined;
  actorLabel: string;
  announcementGroupWid: string;
  timezone: string;
  profiles: EventProfile[];
  calendar: EventsConfig['calendar'];
  prefill: EventFlowPrefill;
  createdAt: string;
}

export function registerEventsCommands(context: PluginCommandContext): void {
  const runtime = requireOfficialCommandRuntime(context);
  const router = context.router;

  router.register('event', 'status', eventCommand({
    mutation: 'none',
    auditAction: 'events.status',
    permission: 'events.configure',
    usage: '/event status'
  }), async (ctx) => {
    const config = parseEventsConfig(await runtime.configFor(requireScopeId(ctx), ctx.message.senderWid));
    return {
      handled: true,
      text: ctx.t('official.events.status', {
        enabled: String(config.enabled),
        profiles: config.eventProfiles.map((profile) => profile.id).join(',') || ctx.t('official.events.none'),
        timezone: config.timezone
      })
    };
  });

  router.register('event', 'cancel', eventCommand({
    auditAction: 'events.cancel',
    permission: 'events.manage',
    usage: '/event cancel'
  }), async (ctx) => ({
    handled: true,
    text: ctx.t('official.events.cancelHelp')
  }));

  router.register('event', '*', eventCommand({
    auditAction: 'events.create',
    usage: '/event [groupName|--chat groupName]'
  }), async (ctx) => startEventFlow(context, ctx));
}

async function startEventFlow(context: PluginCommandContext, ctx: CommandContext) {
  const runtime = requireOfficialCommandRuntime(context);
  const scopeId = requireScopeId(ctx);
  const config = parseEventsConfig(await runtime.configFor(scopeId, ctx.message.senderWid));
  if (!config.enabled) {
    return { handled: true, text: ctx.t('official.events.disabled') };
  }
  if (config.eventProfiles.length === 0) {
    return { handled: true, text: ctx.t('official.events.notConfigured') };
  }
  const eventProfiles = localizeDefaultEventProfiles(config.eventProfiles, ctx.t);
  const announcementGroupWid = config.announcementGroupWid ||
    await context.communityAnnouncementGroupWidForScope?.(scopeId) ||
    ctx.groupWid;
  if (!announcementGroupWid) {
    return { handled: true, text: ctx.t('official.events.notConfigured') };
  }

  const prefill = parseEventPrefillArgs(ctx.remainingArgs ?? ctx.command.args, eventProfiles);
  const startedAt = new Date();
  const initialData = eventInitialFlowData(eventProfiles, prefill, {
    timezone: config.timezone,
    locale: ctx.locale,
    now: startedAt
  });
  const definition = createEventFlowDefinition({
    t: ctx.t,
    profiles: eventProfiles,
    prefill,
    timezone: config.timezone,
    locale: ctx.locale,
    initialData
  });
  registerEventFlowCompletionHandlers(context, definition.flowType, eventProfiles, ctx.t);
  const actorAliases = eventActorWids(ctx);
  const privateActorWid = eventPrivateChatWid(actorAliases) ?? ctx.actor?.wid ?? ctx.message.senderWid;
  const conversationChatId = ctx.message.context === 'group'
    ? privateActorWid
    : ctx.message.chatId;
  const flowMessage = ctx.message.context === 'group' && privateActorWid !== ctx.message.senderWid
    ? {
        ...ctx.message,
        senderWid: privateActorWid,
        authorWid: privateActorWid
      }
    : ctx.message;
  let flowSessionId: string;
  try {
    flowSessionId = await context.flowEngine.startFlow({
      definition,
      message: flowMessage,
      scopeId,
      conversationChatId,
      conversationContext: 'private',
      initialData
    });
  } catch {
    return {
      handled: true,
      text: ctx.message.context === 'group'
        ? ctx.t('official.events.privateStartFailed')
        : ctx.t('official.events.startFailed')
    };
  }
  const draft: EventDraft = {
    flowSessionId,
    flowType: definition.flowType,
    scopeId,
    ...(ctx.groupId ? { groupId: ctx.groupId } : {}),
    ...(ctx.groupWid ? { groupWid: ctx.groupWid } : {}),
    chatId: conversationChatId,
    actorWid: ctx.message.senderWid,
    actorAliases,
    actorLabel: ctx.message.senderDisplayName ?? ctx.message.senderWid,
    announcementGroupWid,
    timezone: config.timezone,
    profiles: eventProfiles,
    calendar: config.calendar,
    prefill,
    createdAt: new Date().toISOString()
  };
  await runtime.dataStore.set(eventDraftKey(scopeId, flowSessionId), draft);
  return {
    handled: true,
    text: ctx.message.context === 'group'
      ? ctx.t('official.events.startedPrivate')
      : ctx.t('official.events.started')
  };
}

function registerEventFlowCompletionHandlers(
  context: PluginCommandContext,
  flowType: string,
  profiles: EventProfile[],
  t: CommandContext['t']
): void {
  const runtime = requireOfficialCommandRuntime(context);
  for (const profile of profiles) {
    context.flowEngine.registerPromptHandler(eventConfirmPurpose(flowType, profile), async (lock, activeTransport) => {
      if (!lock.flowSessionId) {
        return false;
      }
      const snapshot = await context.flowEngine.getSessionSnapshot(lock.flowSessionId);
      if (!snapshot || snapshot.flowType !== flowType || !snapshot.scopeId) {
        return false;
      }
      const draft = await runtime.dataStore.get<EventDraft>(eventDraftKey(snapshot.scopeId, lock.flowSessionId));
      if (!draft) {
        return false;
      }
      const selectedProfileId = eventFlowSelectedProfileId(snapshot);
      if (selectedProfileId !== profile.id) {
        return false;
      }
      await runtime.dataStore.delete(eventDraftKey(snapshot.scopeId, lock.flowSessionId));
      if (!eventFlowConfirmed(snapshot, profile)) {
        await activeTransport.sendText(draft.chatId, t('official.events.cancelled'));
        return true;
      }

      const answers = eventFlowAnswers(snapshot, profile, draft.timezone);
      if (!answers) {
        await activeTransport.sendText(draft.chatId, t('official.events.invalid'));
        return true;
      }
      const permission = eventProfilePermission(profile);
      const permissionAllowed = await eventActorPermissionAllowed(context, {
        actorWids: draft.actorAliases ?? [draft.actorWid],
        action: permission,
        scopeId: draft.scopeId,
        ...(draft.groupId ? { groupId: draft.groupId } : {})
      });
      if (!permissionAllowed) {
        await activeTransport.sendText(draft.chatId, t('official.events.permissionDenied'));
        return true;
      }
      const actorStillInScope = await eventActorStillInScope(context, {
        actorWids: draft.actorAliases ?? [draft.actorWid],
        scopeId: draft.scopeId,
        ...(draft.groupId ? { groupId: draft.groupId } : {}),
        ...(draft.groupWid ? { groupWid: draft.groupWid } : {})
      });
      if (actorStillInScope === false) {
        await activeTransport.sendText(draft.chatId, t('official.events.scopeUnavailable'));
        return true;
      }
      try {
        const db = eventsDatabase(runtime.databases);
        const eventId = newEventId();
        const pollQuestion = renderEventTemplate({
          template: profile.poll.titleTemplate,
          profile,
          answers: answers.answers,
          startsAt: answers.startsAt,
          timezone: draft.timezone,
          creatorDisplayName: draft.actorLabel || draft.actorWid
        });
        const groupTitle = renderEventTemplate({
          template: profile.group.titleTemplate,
          profile,
          answers: answers.answers,
          startsAt: answers.startsAt,
          timezone: draft.timezone,
          creatorDisplayName: draft.actorLabel || draft.actorWid
        });
        const sent = await context.doasPublishPoll?.({
          actorWid: draft.actorWid,
          scopeId: draft.scopeId,
          ...(draft.groupId ? { groupId: draft.groupId } : {}),
          groupWid: draft.announcementGroupWid,
          question: pollQuestion,
          options: selectedOptionLabels(profile),
          allowMultipleAnswers: profile.poll.allowMultipleAnswers,
          reason: `event ${profile.id}`,
          sourcePluginId: EVENTS_PLUGIN_ID
        });
        if (!sent?.messageId) {
          throw new Error('doas poll publisher did not return a message id');
        }
        const now = new Date();
        const closeAt = new Date(answers.startsAt.getTime() - profile.poll.closeOffsetHoursBeforeStart * 3_600_000);
        const cleanupAt = new Date(answers.startsAt.getTime() + profile.group.cleanupOffsetHoursAfterStart * 3_600_000);
        const pollOptions: StoredEventPollOption[] = profile.poll.options.map((option) => ({
          id: option.id,
          label: option.label,
          responseClassId: option.responseClassId
        }));
        const responseClasses: StoredEventResponseClass[] = profile.poll.responseClasses.map((responseClass) => ({
          id: responseClass.id,
          label: responseClass.label,
          includeInEventGroup: responseClass.includeInEventGroup,
          includeInAttendanceCount: responseClass.includeInAttendanceCount
        }));
        insertEvent(db, {
          id: eventId,
          scopeId: draft.scopeId,
          ...(draft.groupId ? { groupId: draft.groupId } : {}),
          ...(draft.groupWid ? { groupWid: draft.groupWid } : {}),
          profileId: profile.id,
          profileLabel: profile.label,
          status: 'scheduled',
          actorWid: draft.actorWid,
          actorLabel: draft.actorLabel,
          announcementGroupWid: draft.announcementGroupWid,
          pollWaMsgId: sent.messageId,
          pollQuestion,
          pollOptions,
          responseClasses,
          answers: answers.answers,
          startsAt: answers.startsAt.toISOString(),
          timezone: draft.timezone,
          closeAt: closeAt.toISOString(),
          cleanupAt: cleanupAt.toISOString(),
          groupTitle,
          calendarDurationMinutes: profile.calendar.durationMinutes,
          ...(calendarLocation(profile, answers.answers) ? { calendarLocation: calendarLocation(profile, answers.answers) } : {}),
          ...(calendarDescription(profile, answers.answers, answers.startsAt, draft.timezone) ? { calendarDescription: calendarDescription(profile, answers.answers, answers.startsAt, draft.timezone) } : {}),
          createdAt: now.toISOString(),
          updatedAt: now.toISOString()
        });
        await appendEventJsonLog(context, {
          action: 'event.created',
          scopeId: draft.scopeId,
          eventId,
          actorWid: draft.actorWid,
          profileId: profile.id,
          pollWaMsgId: sent.messageId,
          metadata: {
            announcementGroupWid: draft.announcementGroupWid,
            pollQuestion,
            pollOptions,
            responseClasses,
            answers: answers.answers,
            startsAt: answers.startsAt.toISOString(),
            closeAt: closeAt.toISOString(),
            cleanupAt: cleanupAt.toISOString(),
            prefill: draft.prefill
          }
        });
        await runtime.enqueuePluginJob({
          jobName: EVENTS_JOBS.close,
          scopeId: draft.scopeId,
          ...(draft.groupId ? { groupId: draft.groupId } : {}),
          ...(draft.groupWid ? { groupWid: draft.groupWid } : {}),
          runAt: closeAt,
          payload: { eventId },
          dedupeKey: `${EVENTS_JOBS.close}:${eventId}`
        });
        await activeTransport.sendText(draft.chatId, t('official.events.pollPublished'));
      } catch (error) {
        await appendEventJsonLog(context, {
          action: 'event.publish_failed',
          scopeId: draft.scopeId,
          actorWid: draft.actorWid,
          profileId: profile.id,
          metadata: {
            reason: error instanceof Error ? error.message : String(error)
          }
        });
        await activeTransport.sendText(draft.chatId, t('official.events.publishFailed', {
          reason: error instanceof Error ? error.message : String(error)
        }));
      }
      return true;
    });
  }
}

function eventCommand(input: {
  mutation?: CommandMetadata['mutation'] | undefined;
  auditAction: string;
  permission?: string | undefined;
  usage: string;
}): CommandMetadata {
  return {
    plane: 'group_operation',
    interaction: 'either_same_chat',
    pluginId: EVENTS_PLUGIN_ID,
    ...(input.permission ? { permission: input.permission } : {}),
    requiresManagedGroup: true,
    privateManagedTarget: {
      mode: 'infer_group_or_community',
      explicitTargetName: 'chat',
      explicitArgPosition: 0,
      collapseCommunities: true
    },
    targets: [CHAT_TARGET, SCOPE_TARGET],
    mutation: input.mutation ?? 'durable',
    auditAction: input.auditAction,
    assistant: {
      intentTags: ['event'],
      argumentHints: [
        '--profile <profileId>',
        '--answer <questionKey=value>',
        '--<questionKey> <value>',
        'Example: /event --profile climbing --place "Sintra" --startsAt "tomorrow at 09:30" --style "Bouldering"'
      ],
      examples: [
        '/event --profile climbing --place "Sintra" --startsAt "tomorrow at 09:30" --style "Bouldering"'
      ],
      executable: true,
      requiresConfirmation: true
    },
    help: {
      familyKey: 'official.events.help.family',
      descriptionKey: 'official.events.help.command',
      usage: input.usage
    }
  };
}

async function eventActorPermissionAllowed(
  context: PluginCommandContext,
  input: {
    actorWids: string[];
    action: string;
    scopeId: string;
    groupId?: string | undefined;
  }
): Promise<boolean> {
  if (!context.explainPermission) {
    return false;
  }
  for (const actorWid of uniqueEventWids(input.actorWids)) {
    const decision = await context.explainPermission({
      actorWid,
      action: input.action,
      scopeId: input.scopeId,
      pluginId: EVENTS_PLUGIN_ID,
      ...(input.groupId ? { groupId: input.groupId } : {})
    });
    if (decision.allowed) {
      return true;
    }
  }
  return false;
}

async function eventActorStillInScope(
  context: PluginCommandContext,
  input: {
    actorWids: string[];
    scopeId: string;
    groupId?: string | undefined;
    groupWid?: string | undefined;
  }
): Promise<boolean | undefined> {
  if (!context.actorInScope) {
    return undefined;
  }
  for (const actorWid of uniqueEventWids(input.actorWids)) {
    if (await context.actorInScope({
      actorWid,
      scopeId: input.scopeId,
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(input.groupWid ? { groupWid: input.groupWid } : {})
    })) {
      return true;
    }
  }
  return false;
}

function eventActorWids(ctx: CommandContext): string[] {
  return uniqueEventWids([
    ctx.actor?.wid,
    ...(ctx.actor?.aliases ?? []),
    ctx.message.senderWid,
    ctx.message.authorWid
  ]);
}

function eventPrivateChatWid(actorWids: string[]): string | undefined {
  return actorWids.find((wid) => wid.endsWith('@c.us')) ?? actorWids.find((wid) => !wid.endsWith('@g.us'));
}

function uniqueEventWids(values: Array<string | undefined>): string[] {
  return [...new Set(values.map((value) => value?.trim() ?? '').filter(Boolean))];
}

function parseEventPrefillArgs(args: string[], profiles: EventProfile[]): EventFlowPrefill {
  const answers: Record<string, string> = {};
  let profileId: string | undefined;
  const questionKeys = new Map<string, string>();
  for (const profile of profiles) {
    for (const question of profile.questions) {
      questionKeys.set(question.key.toLowerCase(), question.key);
    }
  }

  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? '';
    if (!arg.startsWith('--') || arg === '--') {
      continue;
    }
    const [rawFlag, inlineValue] = splitFlag(arg);
    const flag = rawFlag.toLowerCase();
    const next = inlineValue ?? args[index + 1];
    const consumedNext = inlineValue === undefined && next !== undefined && !next.startsWith('--');

    if (flag === 'profile') {
      if (next && !next.startsWith('--')) {
        profileId = next.trim();
        if (consumedNext) index += 1;
      }
      continue;
    }

    if (flag === 'answer') {
      const parsed = next && !next.startsWith('--') ? splitAnswer(next) : undefined;
      if (parsed) {
        const key = questionKeys.get(parsed.key.toLowerCase()) ?? parsed.key;
        answers[key] = parsed.value;
        if (consumedNext) index += 1;
      }
      continue;
    }

    const questionKey = questionKeys.get(flag);
    if (questionKey && next && !next.startsWith('--')) {
      answers[questionKey] = next.trim();
      if (consumedNext) index += 1;
    }
  }

  if (!profileId && profiles.length === 1 && Object.keys(answers).length > 0) {
    profileId = profiles[0]?.id;
  }
  const validProfileId = profileId && profiles.some((profile) => profile.id === profileId)
    ? profileId
    : undefined;
  return {
    ...(validProfileId ? { profileId: validProfileId } : {}),
    answers
  };
}

function splitFlag(arg: string): [string, string | undefined] {
  const body = arg.replace(/^--/, '');
  const equals = body.indexOf('=');
  return equals >= 0
    ? [body.slice(0, equals), body.slice(equals + 1)]
    : [body, undefined];
}

function splitAnswer(value: string): { key: string; value: string } | undefined {
  const equals = value.indexOf('=');
  if (equals <= 0) {
    return undefined;
  }
  const key = value.slice(0, equals).trim();
  const answer = value.slice(equals + 1).trim();
  return key && answer ? { key, value: answer } : undefined;
}

async function appendEventJsonLog(
  context: PluginCommandContext,
  entry: Parameters<typeof appendScopeEventJsonLog>[0]['entry']
): Promise<void> {
  try {
    await appendScopeEventJsonLog({ appConfig: context.config, entry });
  } catch {
    // Do not fail event creation just because the append-only operator log is unavailable.
  }
}

function eventDraftKey(scopeId: string, flowSessionId: string): string {
  return `event-draft:${scopeId}:${flowSessionId}`;
}
