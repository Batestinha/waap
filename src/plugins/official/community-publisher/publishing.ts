import type { ScheduledEventInput } from '../../../platform/transport/transportTypes';
import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import type { PublisherAttribution } from './config';

export type PublisherContent =
  | { kind: 'poll'; question: string; options: string[] }
  | { kind: 'event'; event: ScheduledEventInput }
  | { kind: 'text'; text: string };

export interface PublisherActionInput {
  announcementGroupWid: string;
  actorWid: string;
  actorLabel?: string | undefined;
  sourceChatId: string;
  sourceMessageId?: string | undefined;
  scopeId: string;
  attribution: PublisherAttribution;
  content: PublisherContent;
}

export function buildPublisherActions(input: PublisherActionInput): PluginAction[] {
  const actorLabel = input.actorLabel?.trim() || input.actorWid;
  const auditAction: PluginAction = {
    type: 'audit.record',
    action: 'community-publisher.publish.requested',
    targetJson: {
      kind: input.content.kind,
      actorWid: input.actorWid,
      sourceChatId: input.sourceChatId,
      announcementGroupWid: input.announcementGroupWid,
      scopeId: input.scopeId,
      ...(input.sourceMessageId ? { sourceMessageId: input.sourceMessageId } : {})
    }
  };

  if (input.content.kind === 'poll') {
    return [
      auditAction,
      {
        type: 'message.sendPoll',
        chatId: input.announcementGroupWid,
        question: withAttribution(input.content.question, actorLabel, input.attribution),
        options: input.content.options
      }
    ];
  }

  if (input.content.kind === 'event') {
    return [
      auditAction,
      {
        type: 'message.sendScheduledEvent',
        chatId: input.announcementGroupWid,
        event: withEventAttribution(input.content.event, actorLabel, input.attribution)
      }
    ];
  }

  return [
    auditAction,
    {
      type: 'message.sendText',
      chatId: input.announcementGroupWid,
      text: withAttribution(input.content.text, actorLabel, input.attribution)
    }
  ];
}

export function withAttribution(text: string, actorLabel: string, attribution: PublisherAttribution): string {
  const marker = `Posted for ${actorLabel}`;
  return attribution === 'footer'
    ? `${text}\n\n${marker}`
    : `${marker}: ${text}`;
}

function withEventAttribution(
  event: ScheduledEventInput,
  actorLabel: string,
  attribution: PublisherAttribution
): ScheduledEventInput {
  const marker = `Posted for ${actorLabel}`;
  const description = event.description?.trim();
  const attributedDescription = attribution === 'footer'
    ? [description, marker].filter(Boolean).join('\n\n')
    : [marker, description].filter(Boolean).join('\n\n');
  return {
    ...event,
    ...(attributedDescription ? { description: attributedDescription } : {})
  };
}
