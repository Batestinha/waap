import type { ScheduledEventInput, TransportFile } from '../../transport/transportTypes';

export type PluginAction =
  | {
      type: 'message.sendText';
      chatId: string;
      text: string;
      quotedMessageId?: string | undefined;
    }
  | {
      type: 'message.sendPoll';
      chatId: string;
      question: string;
      options: string[];
      allowMultipleAnswers?: boolean | undefined;
    }
  | {
      type: 'message.sendScheduledEvent';
      chatId: string;
      event: ScheduledEventInput;
    }
  | {
      type: 'message.sendDocument';
      chatId: string;
      file: TransportFile;
      quotedMessageId?: string | undefined;
    }
  | {
      type: 'message.sendMedia';
      chatId: string;
      file: TransportFile;
      caption?: string | undefined;
      quotedMessageId?: string | undefined;
      waitUntilMsgSent?: boolean | undefined;
    }
  | {
      type: 'message.delete';
      messageId: string;
      reason: string;
    }
  | {
      type: 'message.pin';
      messageId: string;
      durationSeconds: number;
      reason: string;
    }
  | {
      type: 'message.unpin';
      messageId: string;
      reason: string;
    }
  | {
      type: 'group.addParticipant';
      groupWid: string;
      userWid: string;
      reason: string;
    }
  | {
      type: 'group.removeParticipant';
      groupWid: string;
      userWid: string;
      reason: string;
    }
  | {
      type: 'group.promoteParticipant';
      groupWid: string;
      userWid: string;
      reason: string;
    }
  | {
      type: 'group.demoteParticipant';
      groupWid: string;
      userWid: string;
      reason: string;
    }
  | {
      type: 'group.lockMessages';
      groupWid: string;
      reason: string;
    }
  | {
      type: 'group.unlockMessages';
      groupWid: string;
      reason: string;
    }
  | {
      type: 'group.lockInfo';
      groupWid: string;
      reason: string;
    }
  | {
      type: 'group.unlockInfo';
      groupWid: string;
      reason: string;
    }
  | {
      type: 'group.revokeInvite';
      groupWid: string;
      reason: string;
    }
  | {
      type: 'group.setSubject';
      groupWid: string;
      subject: string;
      reason: string;
    }
  | {
      type: 'group.setDescription';
      groupWid: string;
      description: string;
      reason: string;
    }
  | {
      type: 'group.approveMembershipRequest';
      groupWid: string;
      userWid: string;
      reason: string;
    }
  | {
      type: 'group.rejectMembershipRequest';
      groupWid: string;
      userWid: string;
      reason: string;
    }
  | {
      type: 'community.unlinkGroup';
      groupWid: string;
      parentCommunityWid: string;
      reason: string;
    }
  | {
      type: 'group.leave';
      groupWid: string;
      reason: string;
    }
  | {
      type: 'group.decommission';
      groupWid: string;
      reason: string;
    }
  | {
      type: 'community.decommission';
      groupWid: string;
      reason: string;
    }
  | {
      type: 'community.decommissionWithChildren';
      groupWid: string;
      reason: string;
    }
  | {
      type: 'plugin.enqueueJob';
      pluginId: string;
      jobName: string;
      scopeId?: string | undefined;
      runAt: Date;
      payload: unknown;
      dedupeKey?: string | undefined;
    }
  | {
      type: 'audit.record';
      action: string;
      targetJson?: unknown | undefined;
      metadataJson?: unknown | undefined;
    };

export const DANGEROUS_PLUGIN_ACTION_TYPES = [
  'message.delete',
  'message.pin',
  'message.unpin',
  'group.addParticipant',
  'group.removeParticipant',
  'group.promoteParticipant',
  'group.demoteParticipant',
  'group.lockMessages',
  'group.unlockMessages',
  'group.lockInfo',
  'group.unlockInfo',
  'group.revokeInvite',
  'group.setSubject',
  'group.setDescription',
  'group.approveMembershipRequest',
  'group.rejectMembershipRequest',
  'community.unlinkGroup',
  'group.leave',
  'group.decommission',
  'community.decommission',
  'community.decommissionWithChildren'
] as const satisfies readonly PluginAction['type'][];

const KNOWN_PLUGIN_ACTION_TYPES = new Set<string>([
  'message.sendText',
  'message.sendPoll',
  'message.sendScheduledEvent',
  'message.sendDocument',
  'message.sendMedia',
  'message.delete',
  'message.pin',
  'message.unpin',
  'group.addParticipant',
  'group.removeParticipant',
  'group.promoteParticipant',
  'group.demoteParticipant',
  'group.lockMessages',
  'group.unlockMessages',
  'group.lockInfo',
  'group.unlockInfo',
  'group.revokeInvite',
  'group.setSubject',
  'group.setDescription',
  'group.approveMembershipRequest',
  'group.rejectMembershipRequest',
  'community.unlinkGroup',
  'group.leave',
  'group.decommission',
  'community.decommission',
  'community.decommissionWithChildren',
  'plugin.enqueueJob',
  'audit.record'
]);

export function isDangerousPluginActionType(actionType: string): boolean {
  return (DANGEROUS_PLUGIN_ACTION_TYPES as readonly string[]).includes(actionType);
}

export function isKnownPluginAction(value: unknown): value is PluginAction {
  return Boolean(
    value &&
    typeof value === 'object' &&
    'type' in value &&
    typeof (value as { type?: unknown }).type === 'string' &&
    KNOWN_PLUGIN_ACTION_TYPES.has((value as { type: string }).type)
  );
}
