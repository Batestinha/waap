import type { ScheduledEventInput } from '../../../platform/transport/transportTypes';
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
    case 'poll':
      return 'poll';
    case 'event':
      return 'event';
    case 'text':
      return 'text';
  }
}

function publishContent(request: ParsedPublishRequest): Parameters<typeof buildPublisherActions>[0]['content'] {
  switch (request.kind) {
    case 'poll':
      return { kind: 'poll', question: request.question, options: request.options };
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
  if (request.kind === 'poll') {
    if (
      request.options.length > config.limits.maxPollOptions ||
      characterLength(withAttribution(request.question, actorLabel, config.attribution)) > config.limits.maxQuestionLength
    ) {
      return 'Poll content exceeds configured limits.';
    }
  }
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
