import type { PollVoteUpdate, ScheduledEventInput } from '../../../platform/transport/transportTypes';
import type {
  PluginMessageEvent,
  PluginRuntimeHooks
} from '../../../platform/pluginRuntime/types';
import type { PluginRuntimeContext } from '../../../platform/pluginRuntime/runtime/pluginRuntimeContext';
import { parsePublisherConfig, type PublisherConfig } from './config';
import {
  COMMUNITY_PUBLISHER_PLUGIN_ID,
  permissionForCapability,
  type CommunityPublisherCapability
} from './manifest';
import { parseMentionPublish, type ParsedPublishRequest } from './parser';
import {
  getPublisherPoll,
  PUBLISHER_POLL_CLOSE_JOB,
  updatePublisherPoll,
  type PublisherPollRecord,
  type PublisherPollTally
} from './pollStore';
import { buildPublisherActions, withAttribution } from './publishing';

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
      if (job.jobName !== PUBLISHER_POLL_CLOSE_JOB) {
        return;
      }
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
      const closed = await updatePublisherPoll(context.dataStore, record.scopeId, record.id, {
        status: 'closed',
        closedAt: new Date().toISOString(),
        tally
      });
      const closedRecord = closed ?? { ...record, status: 'closed' as const, tally };
      return [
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
    }
  };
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

function renderTally(record: PublisherPollRecord): string {
  const tally = record.tally ?? { totalVoters: 0, options: [] };
  return [
    `Poll closed: ${record.question}`,
    `Total voters: ${tally.totalVoters}`,
    '',
    ...tally.options.map((option) => `${option.number}. ${option.label}: ${option.votes}`)
  ].join('\n');
}
