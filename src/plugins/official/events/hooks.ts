import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import type { PluginJobEvent, PluginPollVotePluginEvent, PluginRuntimeHooks } from '../../../platform/pluginRuntime/types';
import type { PollVoteUpdate } from '../../../platform/transport/transportTypes';
import type { PluginRuntimeContext } from '../../../platform/pluginRuntime/runtime/pluginRuntimeContext';
import { parseEventsConfig } from './config';
import { writeScopeCalendar } from './ics';
import { EVENTS_JOBS, EVENTS_PLUGIN_ID } from './manifest';
import {
  appendEventLog,
  eventsDatabase,
  getEvent,
  getEventByPoll,
  listCalendarEvents,
  listVotes,
  markEventCleaned,
  markEventClosed,
  markEventFailed,
  saveCreatedGroupParticipants,
  upsertVote,
  type StoredEventRecord,
  type StoredEventVote
} from './store';

export function createEventsHooks(context: PluginRuntimeContext): PluginRuntimeHooks {
  return {
    async onPollVote(event) {
      await handlePollVote(context, event);
    },
    async onPluginJob(event) {
      return handleEventJob(context, event);
    }
  };
}

async function handlePollVote(context: PluginRuntimeContext, event: PluginPollVotePluginEvent): Promise<void> {
  const db = eventsDatabase(context.databases);
  const record = getEventByPoll(db, event.vote.pollWaMsgId);
  if (!record) {
    return;
  }
  upsertVote(db, record.id, event.vote);
}

async function handleEventJob(context: PluginRuntimeContext, event: PluginJobEvent): Promise<PluginAction[]> {
  if (event.jobName === EVENTS_JOBS.close) {
    return closeEvent(context, event);
  }
  if (event.jobName === EVENTS_JOBS.cleanup) {
    return cleanupEvent(context, event);
  }
  return [];
}

async function closeEvent(context: PluginRuntimeContext, job: PluginJobEvent): Promise<PluginAction[]> {
  const db = eventsDatabase(context.databases);
  const eventId = jobPayloadEventId(job.payload);
  if (!eventId) {
    return [audit('events.job.skipped', { jobName: job.jobName, reason: 'missing eventId' })];
  }
  const record = getEvent(db, eventId);
  if (!record || record.status !== 'scheduled') {
    return [audit('events.job.skipped', { jobName: job.jobName, eventId, reason: 'event missing or not scheduled' })];
  }

  try {
    const liveVotes = context.pollVotesFor ? await context.pollVotesFor(record.pollWaMsgId) : [];
    for (const vote of liveVotes) {
      upsertVote(db, record.id, vote);
    }
    const votes = liveVotes.length > 0 ? liveVotes : votesFromStore(listVotes(db, record.id), record);
    const attendeeWids = attendeeWidsFromVotes(record, votes);
    let subgroupChatId: string | undefined;
    let subgroupTitle: string | undefined;

    if (attendeeWids.length > 0) {
      if (!context.createGroup) {
        throw new Error('Plugin runtime does not expose createGroup.');
      }
      await context.ensureChatArchivePolicyForScope?.(record.scopeId);
      const parentGroupWid = await context.communityGroupWidForScope?.(record.scopeId);
      const created = await context.createGroup({
        title: record.groupTitle,
        participantWids: attendeeWids,
        ...(parentGroupWid ? { parentGroupWid } : {}),
        autoSendInviteV4: true
      });
      subgroupChatId = created.chatId;
      subgroupTitle = created.title;
      saveCreatedGroupParticipants(db, record.id, created.participants);
      await context.registerManagedGroup?.({
        scopeId: record.scopeId,
        chatId: created.chatId,
        displayName: created.title
      });
    }

    const closedAt = new Date().toISOString();
    markEventClosed(db, {
      eventId: record.id,
      ...(subgroupChatId ? { subgroupChatId } : {}),
      ...(subgroupTitle ? { subgroupTitle } : {}),
      closedAt
    });
    appendEventLog(db, {
      eventId: record.id,
      action: 'events.closed',
      metadata: { attendeeCount: attendeeWids.length, subgroupChatId }
    });
    const config = parseEventsConfig(await context.configFor(record.scopeId));
    await writeScopeCalendar({
      appConfig: context.config,
      config,
      scopeId: record.scopeId,
      events: listCalendarEvents(db, record.scopeId)
    });
    return [
      {
        type: 'plugin.enqueueJob',
        pluginId: EVENTS_PLUGIN_ID,
        jobName: EVENTS_JOBS.cleanup,
        scopeId: record.scopeId,
        runAt: new Date(record.cleanupAt),
        payload: { eventId: record.id }
      },
      audit('events.closed', { eventId: record.id, attendeeCount: attendeeWids.length, subgroupChatId })
    ];
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    markEventFailed(db, record.id, reason, new Date().toISOString());
    appendEventLog(db, { eventId: record.id, action: 'events.close.failed', metadata: { reason } });
    return [audit('events.close.failed', { eventId: record.id, reason })];
  }
}

async function cleanupEvent(context: PluginRuntimeContext, job: PluginJobEvent): Promise<PluginAction[]> {
  const db = eventsDatabase(context.databases);
  const eventId = jobPayloadEventId(job.payload);
  if (!eventId) {
    return [audit('events.job.skipped', { jobName: job.jobName, reason: 'missing eventId' })];
  }
  const record = getEvent(db, eventId);
  if (!record || record.status === 'cleaned') {
    return [audit('events.job.skipped', { jobName: job.jobName, eventId, reason: 'event missing or already cleaned' })];
  }

  try {
    let deletionResult: unknown;
    if (record.subgroupChatId) {
      if (!context.deleteGroupForAllMembers) {
        throw new Error('Plugin runtime does not expose deleteGroupForAllMembers.');
      }
      deletionResult = await context.deleteGroupForAllMembers({
        scopeId: record.scopeId,
        chatId: record.subgroupChatId,
        reason: 'event cleanup'
      });
    }
    const cleanedAt = new Date().toISOString();
    markEventCleaned(db, record.id, cleanedAt);
    await setCleanupFailureStatus(context, record.scopeId, null);
    appendEventLog(db, {
      eventId: record.id,
      action: 'events.cleaned',
      metadata: { deletionResult }
    });
    return [audit('events.cleaned', { eventId: record.id, deletionResult })];
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    markEventFailed(db, record.id, reason, new Date().toISOString());
    await setCleanupFailureStatus(context, record.scopeId, {
      message: record.subgroupChatId
        ? `Event subgroup ${record.subgroupChatId} cleanup failed before group deletion: ${reason}`
        : `Event cleanup failed: ${reason}`,
      at: new Date().toISOString()
    });
    appendEventLog(db, { eventId: record.id, action: 'events.cleanup.failed', metadata: { reason } });
    return [audit('events.cleanup.failed', { eventId: record.id, reason })];
  }
}

async function setCleanupFailureStatus(
  context: PluginRuntimeContext,
  scopeId: string,
  failure: { message: string; at: string } | null
): Promise<void> {
  if (!context.setConfig) {
    return;
  }
  try {
    const config = parseEventsConfig(await context.configFor(scopeId));
    await context.setConfig(scopeId, {
      cleanup: {
        ...config.cleanup,
        lastFailureMessage: failure?.message ?? '',
        lastFailureAt: failure?.at ?? ''
      }
    });
  } catch (error) {
    context.logger.warn({ error, scopeId }, 'Unable to persist official.events cleanup failure status');
  }
}

function attendeeWidsFromVotes(record: StoredEventRecord, votes: PollVoteUpdate[]): string[] {
  const attendeeOptionIds = new Set(record.attendeeOptionIds);
  const attendees = new Set<string>();
  for (const vote of votes) {
    const selected = selectedEventOptionIds(record, vote);
    if (selected.some((optionId) => attendeeOptionIds.has(optionId))) {
      attendees.add(vote.voterWid);
    }
  }
  return [...attendees].sort();
}

function selectedEventOptionIds(record: StoredEventRecord, vote: PollVoteUpdate): string[] {
  const selected = new Set<string>();
  for (const name of vote.selectedOptionNames) {
    const option = record.pollOptions.find((candidate) => candidate.label === name);
    if (option) {
      selected.add(option.id);
    }
  }
  for (const number of vote.selectedOptionNumbers) {
    const option = record.pollOptions[number - 1];
    if (option) {
      selected.add(option.id);
    }
  }
  for (const id of vote.selectedOptionIds) {
    const direct = record.pollOptions.find((candidate) => candidate.id === id);
    if (direct) {
      selected.add(direct.id);
      continue;
    }
    const localId = Number(id);
    if (Number.isSafeInteger(localId) && localId >= 0) {
      const option = record.pollOptions[localId];
      if (option) {
        selected.add(option.id);
      }
    }
  }
  return [...selected];
}

function votesFromStore(votes: StoredEventVote[], record: StoredEventRecord): PollVoteUpdate[] {
  return votes.map((vote) => ({
    pollWaMsgId: record.pollWaMsgId,
    pollChatId: record.announcementGroupWid,
    voterWid: vote.voterWid,
    selectedOptions: [],
    selectedOptionIds: vote.selectedOptionIds,
    selectedOptionNames: vote.selectedOptionNames,
    selectedOptionNumbers: vote.selectedOptionNumbers,
    ...(vote.interactedAt ? { interactedAt: new Date(vote.interactedAt) } : {})
  }));
}

function jobPayloadEventId(payload: unknown): string | undefined {
  return payload && typeof payload === 'object' && typeof (payload as { eventId?: unknown }).eventId === 'string'
    ? (payload as { eventId: string }).eventId
    : undefined;
}

function audit(action: string, metadataJson: unknown): PluginAction {
  return {
    type: 'audit.record',
    action,
    metadataJson
  };
}
