import type { PollVoteUpdate, ScheduledEventInput } from '../../../platform/transport/transportTypes';
import type {
  PluginJobEvent,
  PluginMessageEvent,
  PluginRuntimeHooks
} from '../../../platform/pluginRuntime/types';
import type { PluginRuntimeContext } from '../../../platform/pluginRuntime/runtime/pluginRuntimeContext';
import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import { parsePublisherConfig, type PublisherConfig } from './config';
import {
  COMMUNITY_PUBLISHER_PLUGIN_ID,
  permissionForCapability,
  type CommunityPublisherCapability
} from './manifest';
import { parseMentionPublish, type ParsedPublishRequest } from './parser';
import {
  getPublisherPoll,
  PUBLISHER_OUTING_CLEANUP_JOB,
  PUBLISHER_POLL_CLOSE_JOB,
  updatePublisherPoll,
  type PublisherPollRecord,
  type PublisherPollTally
} from './pollStore';
import { buildPublisherActions, withAttribution } from './publishing';

const OUTING_CLEANUP_DELAY_MS = 24 * 60 * 60 * 1000;

export function createCommunityPublisherHooks(context: PluginRuntimeContext): PluginRuntimeHooks {
  return {
    async onMessage(event) {
      const config = parsePublisherConfig(await context.configFor(event.scopeId, event.actorWid));
      if (!config.enabled || !config.allowMentions || event.isCommandLike || !isBotMention(event)) {
        return;
      }

      const parsed = parseMentionPublish(event.message.body, config.defaultTimezone);
      if (!parsed.ok) {
        return;
      }

      const capability = capabilityForRequest(parsed.value);
      const permission = await context.explainPermission?.({
        actorWid: event.actorWid,
        action: permissionForCapability(capability),
        scopeId: event.scopeId,
        pluginId: COMMUNITY_PUBLISHER_PLUGIN_ID,
        ...(event.groupId ? { groupId: event.groupId } : {})
      }) ?? {
        allowed: false,
        reasons: ['Permission explanation is unavailable.']
      };
      if (!permission.allowed) {
        return [{
          type: 'audit.record',
          action: 'community-publisher.mention.denied',
          targetJson: {
            actorWid: event.actorWid,
            scopeId: event.scopeId,
            kind: parsed.value.kind
          },
          metadataJson: {
            reasons: permission.reasons
          }
        }];
      }

      const ready = await publisherReady(context, config);
      if (!ready.ok) {
        return [{
          type: 'message.sendText',
          chatId: event.message.chatId,
          quotedMessageId: event.message.id,
          text: ready.text
        }];
      }

      if (event.managementMode === 'OBSERVE') {
        return [{
          type: 'audit.record',
          action: 'community-publisher.publish.skipped',
          targetJson: {
            actorWid: event.actorWid,
            scopeId: event.scopeId,
            kind: parsed.value.kind
          },
          metadataJson: {
            reason: 'management mode OBSERVE permits audit-only plugin actions'
          }
        }];
      }

      const limitError = limitErrorFor(parsed.value, config, actorLabelFor(event));
      if (limitError) {
        return [{
          type: 'message.sendText',
          chatId: event.message.chatId,
          quotedMessageId: event.message.id,
          text: limitError
        }];
      }

      return buildPublisherActions({
        announcementGroupWid: ready.announcementGroupWid,
        actorWid: event.actorWid,
        actorLabel: actorLabelFor(event),
        sourceChatId: event.message.chatId,
        sourceMessageId: event.message.id,
        scopeId: event.scopeId,
        attribution: config.attribution,
        content: publishContent(parsed.value)
      });
    },

    async onPluginJob(job) {
      if (job.jobName === PUBLISHER_POLL_CLOSE_JOB) {
        return closePublisherPoll(context, job);
      }
      if (job.jobName === PUBLISHER_OUTING_CLEANUP_JOB) {
        return cleanupOuting(context, job);
      }
    }
  };
}

async function closePublisherPoll(
  context: PluginRuntimeContext,
  job: PluginJobEvent
): Promise<PluginAction[] | void> {
  const pollId = pollIdFromPayload(job.payload);
  if (!pollId) {
    return [{
      type: 'audit.record',
      action: 'community-publisher.poll.close.skipped',
      metadataJson: { reason: 'missing pollId' }
    }];
  }
  const record = await getPublisherPoll(context.dataStore, job.scopeId, pollId);
  if (!record || record.status !== 'open') {
    return;
  }
  if (!context.pollVotesFor) {
    return [{
      type: 'audit.record',
      action: 'community-publisher.poll.close.failed',
      targetJson: { pollId },
      metadataJson: { reason: 'pollVotesFor runtime API unavailable' }
    }];
  }

  const votes = await context.pollVotesFor(record.pollWaMsgId);
  const tally = tallyPoll(record, votes);
  const closedAt = new Date().toISOString();
  const closed = await updatePublisherPoll(context.dataStore, record.scopeId, record.id, {
    status: 'closed',
    closedAt,
    tally
  });
  const closedRecord = closed ?? { ...record, status: 'closed' as const, closedAt, tally };
  const actions: PluginAction[] = [
    {
      type: 'audit.record',
      action: 'community-publisher.poll.closed',
      targetJson: {
        pollId: record.id,
        pollWaMsgId: record.pollWaMsgId,
        announcementGroupWid: record.announcementGroupWid
      },
      metadataJson: tally
    },
    {
      type: 'message.sendText',
      chatId: record.announcementGroupWid,
      text: renderTally(closedRecord)
    }
  ];
  actions.push(...await materializeOuting(context, job, closedRecord, tally));
  return actions;
}

async function materializeOuting(
  context: PluginRuntimeContext,
  job: PluginJobEvent,
  record: PublisherPollRecord,
  tally: PublisherPollTally
): Promise<PluginAction[]> {
  if (!record.outing.enabled) {
    return [];
  }
  const outing = record.outing;
  if (!outing.dateAt || !outing.location || !outing.attendingOptionNumber) {
    return failOuting(context, record, 'Outing metadata is incomplete.');
  }
  const attendeeWids = attendeeWidsFor(tally, outing.attendingOptionNumber);
  if (attendeeWids.length === 0) {
    await updatePublisherPoll(context.dataStore, record.scopeId, record.id, {
      outing: {
        ...outing,
        lifecycleStatus: 'skipped',
        cleanupStatus: 'completed',
        cleanupError: 'No attendees voted for the attending option.'
      }
    });
    return [
      {
        type: 'audit.record',
        action: 'community-publisher.outing.skipped',
        targetJson: { pollId: record.id },
        metadataJson: { reason: 'no attendees' }
      },
      {
        type: 'message.sendText',
        chatId: record.announcementGroupWid,
        text: `No outing group created for "${record.question}" because nobody voted for the attending option.`
      }
    ];
  }

  const missingRuntime = missingOutingRuntime(context, [
    'ensureChatArchivePolicyForScope',
    'createGroup',
    'registerManagedGroup'
  ]);
  if (missingRuntime.length > 0) {
    return failOuting(context, record, `Outing runtime API unavailable: ${missingRuntime.join(', ')}`);
  }

  const parentGroupWid = outing.communityGroupWid ??
    await context.communityGroupWidForScope?.(record.scopeId) ??
    job.groupWid;
  if (!parentGroupWid) {
    return failOuting(context, record, 'Community parent group could not be resolved.');
  }

  const parentCapabilities = context.botCapabilitiesFor
    ? await context.botCapabilitiesFor(parentGroupWid).catch(() => undefined)
    : undefined;
  if (parentCapabilities && (!parentCapabilities.botIsAdmin || !parentCapabilities.canAddMembers)) {
    return failOuting(context, record, 'Bot cannot create a child group in the community.');
  }

  const archivePolicy = await context.ensureChatArchivePolicyForScope!(record.scopeId);
  const groupTitle = outing.groupTitle ?? normalizedOutingTitle(record);
  const created = await context.createGroup!({
    title: groupTitle,
    participantWids: attendeeWids,
    parentGroupWid
  });
  await context.registerManagedGroup!({
    scopeId: record.scopeId,
    chatId: created.chatId,
    displayName: groupTitle
  });

  const outingDate = new Date(outing.dateAt);
  const cleanupAt = new Date(outingDate.getTime() + OUTING_CLEANUP_DELAY_MS);
  const now = new Date().toISOString();
  await updatePublisherPoll(context.dataStore, record.scopeId, record.id, {
    outing: {
      ...outing,
      communityGroupWid: parentGroupWid,
      groupWid: created.chatId,
      groupTitle,
      participantWids: attendeeWids,
      lifecycleStatus: 'active',
      groupCreatedAt: now,
      archiveEnsuredAt: now,
      eventRequestedAt: now,
      cleanupAt: cleanupAt.toISOString(),
      cleanupStatus: 'pending'
    }
  });

  const event: ScheduledEventInput = {
    title: groupTitle,
    startsAt: outingDate,
    timezone: outing.timezone ?? 'UTC',
    location: outing.location,
    description: `Poll: ${record.question}`
  };
  return [
    {
      type: 'audit.record',
      action: 'community-publisher.outing.created',
      targetJson: {
        pollId: record.id,
        groupWid: created.chatId,
        communityGroupWid: parentGroupWid
      },
      metadataJson: {
        participantWids: attendeeWids,
        archiveScopeIds: archivePolicy.scopeIds ?? [],
        cleanupAt: cleanupAt.toISOString()
      }
    },
    {
      type: 'message.sendScheduledEvent',
      chatId: created.chatId,
      event
    },
    {
      type: 'plugin.enqueueJob',
      pluginId: job.pluginId,
      jobName: PUBLISHER_OUTING_CLEANUP_JOB,
      scopeId: record.scopeId,
      runAt: cleanupAt,
      payload: { pollId: record.id }
    },
    {
      type: 'message.sendText',
      chatId: record.announcementGroupWid,
      text: `Outing group created: ${groupTitle}\nParticipants: ${attendeeWids.length}\nCleanup scheduled: ${cleanupAt.toISOString()}`
    }
  ];
}

async function cleanupOuting(
  context: PluginRuntimeContext,
  job: PluginJobEvent
): Promise<PluginAction[] | void> {
  const pollId = pollIdFromPayload(job.payload);
  if (!pollId) {
    return [{
      type: 'audit.record',
      action: 'community-publisher.outing.cleanup.skipped',
      metadataJson: { reason: 'missing pollId' }
    }];
  }
  const record = await getPublisherPoll(context.dataStore, job.scopeId, pollId);
  if (!record?.outing.enabled || !record.outing.groupWid) {
    return;
  }
  if (record.outing.cleanupStatus === 'completed') {
    return;
  }
  const missingRuntime = missingOutingRuntime(context, [
    'ensureChatArchivePolicyForScope',
    'removeParticipant',
    'leaveGroup',
    'detachManagedGroup'
  ]);
  if (missingRuntime.length > 0) {
    return failOuting(context, record, `Outing cleanup runtime API unavailable: ${missingRuntime.join(', ')}`);
  }

  await context.ensureChatArchivePolicyForScope!(record.scopeId);
  const groupWid = record.outing.groupWid;
  const participantFailures: string[] = [];
  for (const participantWid of record.outing.participantWids ?? []) {
    try {
      await context.removeParticipant!(groupWid, participantWid);
    } catch (error) {
      participantFailures.push(`${participantWid}: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  try {
    await context.leaveGroup!(groupWid);
    await context.detachManagedGroup!({ scopeId: record.scopeId, chatId: groupWid });
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    return failOuting(context, record, `Outing cleanup failed: ${reason}`);
  }

  const cleanupError = participantFailures.length > 0
    ? `Participant removals failed: ${participantFailures.join('; ')}`
    : undefined;
  await updatePublisherPoll(context.dataStore, record.scopeId, record.id, {
    outing: {
      ...record.outing,
      lifecycleStatus: cleanupError ? 'failed' : 'cleanup_completed',
      cleanupStatus: cleanupError ? 'failed' : 'completed',
      ...(cleanupError ? { cleanupError } : {})
    }
  });
  return [
    {
      type: 'audit.record',
      action: cleanupError
        ? 'community-publisher.outing.cleanup.partial'
        : 'community-publisher.outing.cleanup.completed',
      targetJson: {
        pollId: record.id,
        groupWid
      },
      ...(cleanupError ? { metadataJson: { cleanupError } } : {})
    },
    {
      type: 'message.sendText',
      chatId: record.announcementGroupWid,
      text: cleanupError
        ? `Outing group cleanup finished with participant removal errors for ${record.outing.groupTitle ?? groupWid}.`
        : `Outing group cleaned up: ${record.outing.groupTitle ?? groupWid}`
    }
  ];
}

async function failOuting(
  context: PluginRuntimeContext,
  record: PublisherPollRecord,
  reason: string
): Promise<PluginAction[]> {
  await updatePublisherPoll(context.dataStore, record.scopeId, record.id, {
    outing: {
      ...record.outing,
      lifecycleStatus: 'failed',
      cleanupStatus: 'failed',
      cleanupError: reason
    }
  });
  return [
    {
      type: 'audit.record',
      action: 'community-publisher.outing.failed',
      targetJson: {
        pollId: record.id,
        groupWid: record.outing.groupWid
      },
      metadataJson: { reason }
    },
    {
      type: 'message.sendText',
      chatId: record.announcementGroupWid,
      text: `Outing setup failed for "${record.question}": ${reason}`
    }
  ];
}

function isBotMention(event: PluginMessageEvent): boolean {
  return Boolean(event.botWid && event.message.mentionedWids.includes(event.botWid));
}

async function publisherReady(
  context: PluginRuntimeContext,
  config: PublisherConfig
): Promise<
  | { ok: true; announcementGroupWid: string }
  | { ok: false; text: string }
> {
  if (!config.announcementGroupWid) {
    return { ok: false, text: 'Set announcementGroupWid before publishing.' };
  }
  const capabilities = context.botCapabilitiesFor
    ? await context.botCapabilitiesFor(config.announcementGroupWid).catch(() => undefined)
    : undefined;
  if (capabilities && (!capabilities.botIsMember || !capabilities.canSend)) {
    return { ok: false, text: 'The bot cannot send to the configured announcement group.' };
  }
  return { ok: true, announcementGroupWid: config.announcementGroupWid };
}

function capabilityForRequest(request: ParsedPublishRequest): CommunityPublisherCapability {
  switch (request.kind) {
    case 'event':
      return 'event';
    case 'text':
      return 'text';
  }
}

function publishContent(request: ParsedPublishRequest): Parameters<typeof buildPublisherActions>[0]['content'] {
  switch (request.kind) {
    case 'event':
      return { kind: 'event', event: request.event };
    case 'text':
      return { kind: 'text', text: request.text };
  }
}

function limitErrorFor(
  request: ParsedPublishRequest,
  config: PublisherConfig,
  actorLabel: string
): string | undefined {
  if (request.kind === 'event' && !eventFitsLimits(request.event, config)) {
    return 'Event content exceeds configured limits.';
  }
  if (
    request.kind === 'text' &&
    characterLength(withAttribution(request.text, actorLabel, config.attribution)) > config.limits.maxTextLength
  ) {
    return 'Text exceeds configured limits.';
  }
  return undefined;
}

function eventFitsLimits(event: ScheduledEventInput, config: PublisherConfig): boolean {
  return characterLength(event.title) <= config.limits.maxEventTitleLength &&
    characterLength(event.description ?? '') <= config.limits.maxDescriptionLength &&
    characterLength(event.location ?? '') <= config.limits.maxLocationLength;
}

function actorLabelFor(event: PluginMessageEvent): string {
  return event.message.senderDisplayName?.trim() || event.actorWid;
}

function characterLength(value: string): number {
  return Array.from(value).length;
}

function pollIdFromPayload(payload: unknown): string | undefined {
  return payload && typeof payload === 'object' && 'pollId' in payload && typeof payload.pollId === 'string'
    ? payload.pollId
    : undefined;
}

function tallyPoll(record: PublisherPollRecord, votes: PollVoteUpdate[]): PublisherPollTally {
  const optionVotes = new Map<number, Set<string>>();
  for (let optionNumber = 1; optionNumber <= record.options.length; optionNumber += 1) {
    optionVotes.set(optionNumber, new Set());
  }

  for (const vote of votes) {
    for (const optionNumber of selectedOptionNumbers(record, vote)) {
      optionVotes.get(optionNumber)?.add(vote.voterWid);
    }
  }

  const allVoters = new Set<string>();
  const options = record.options.map((label, index) => {
    const number = index + 1;
    const voterWids = [...(optionVotes.get(number) ?? new Set<string>())].sort();
    for (const voterWid of voterWids) {
      allVoters.add(voterWid);
    }
    return {
      number,
      label,
      votes: voterWids.length,
      voterWids
    };
  });
  return {
    totalVoters: allVoters.size,
    options
  };
}

function selectedOptionNumbers(record: PublisherPollRecord, vote: PollVoteUpdate): number[] {
  const numbers = new Set<number>();
  for (const number of vote.selectedOptionNumbers) {
    if (number >= 1 && number <= record.options.length) {
      numbers.add(number);
    }
  }
  for (const name of vote.selectedOptionNames) {
    const number = optionNumberFromName(record, name);
    if (number !== undefined) {
      numbers.add(number);
    }
  }
  return [...numbers].sort((left, right) => left - right);
}

function optionNumberFromName(record: PublisherPollRecord, name: string): number | undefined {
  const directNumber = Number(name.trim().match(/^(\d+)[.)\s-]+/)?.[1]);
  if (Number.isSafeInteger(directNumber) && directNumber >= 1 && directNumber <= record.options.length) {
    return directNumber;
  }
  const normalizedName = stripPollNumber(name).toLowerCase();
  const index = record.options.findIndex((option) => option.toLowerCase() === normalizedName);
  return index >= 0 ? index + 1 : undefined;
}

function stripPollNumber(value: string): string {
  return value.trim().replace(/^\d+[.)\s-]+/, '').trim();
}

type OutingRuntimeMethod =
  | 'ensureChatArchivePolicyForScope'
  | 'createGroup'
  | 'registerManagedGroup'
  | 'detachManagedGroup'
  | 'removeParticipant'
  | 'leaveGroup';

function missingOutingRuntime(context: PluginRuntimeContext, methods: OutingRuntimeMethod[]): string[] {
  return methods.filter((method) => typeof context[method] !== 'function');
}

function attendeeWidsFor(tally: PublisherPollTally, optionNumber: number): string[] {
  return [...new Set(
    tally.options.find((option) => option.number === optionNumber)?.voterWids ?? []
  )].sort();
}

function normalizedOutingTitle(record: PublisherPollRecord): string {
  const date = record.outing.dateAt?.slice(0, 10) ?? 'date pending';
  const location = normalizeTitlePart(record.outing.location ?? record.question);
  return truncateTitle(`Outing ${date} - ${location}`, 80);
}

function normalizeTitlePart(value: string): string {
  return value
    .normalize('NFKC')
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\s+/g, ' ')
    .trim();
}

function truncateTitle(value: string, maxCharacters: number): string {
  const characters = Array.from(value);
  if (characters.length <= maxCharacters) {
    return value;
  }
  return `${characters.slice(0, Math.max(0, maxCharacters - 3)).join('').trimEnd()}...`;
}

function renderTally(record: PublisherPollRecord): string {
  const tally = record.tally ?? { totalVoters: 0, options: [] };
  return [
    `Poll closed: ${record.question}`,
    `Total voters: ${tally.totalVoters}`,
    '',
    ...tally.options.map((option) => `${option.number}. ${option.label}: ${option.votes}`)
  ].join('\n');
}
