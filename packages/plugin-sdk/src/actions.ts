import type { MessageSlotRef } from './message-slot';
import type { TemplateMessageMentions } from './template-mentions';
import type { ContactCardInput, GroupHistoryMessageCount, GroupHistoryShareMode, PrivateDeliveryFallback, QuotePolicy, ScheduledEventInput, StickerPackInput, TransportFile } from './transport';

export interface PluginActionAuditRecord {
  action: string;
  targetJson?: Record<string, unknown> | undefined;
  metadataJson?: Record<string, unknown> | undefined;
}

export type PluginActionPrivateDeliveryFallback = PrivateDeliveryFallback;

export type PluginAction =
  | {
      type: 'message.sendText';
      /** Used only by the bundled assistant to associate a successful conversational reply with an opted-in room. */
      assistantPersonalityTicket?: { id: string; generation: number } | undefined;
      /** Recheck the owning plugin’s delivery.v1 / allowDelivery service before every transport attempt. */
      deliveryCheck?: Record<string, unknown> | undefined;
      mentionedWids?: TemplateMessageMentions['mentionedWids'];
      inlineMentions?: TemplateMessageMentions['inlineMentions'];
      mentionAll?: TemplateMessageMentions['mentionAll'];
      groupMentions?: TemplateMessageMentions['groupMentions'];
      chatId: string;
      text: string;
      /** Files and cards configured for this catalog message. */
      messageSlot?: MessageSlotRef | undefined;
      idempotencyKey?: string | undefined;
      quotePolicy?: QuotePolicy | undefined;
      quotedMessageId?: string | undefined;
      requiredRemoteChatId?: string | undefined;
      privateDeliveryFallback?: PluginActionPrivateDeliveryFallback | undefined;
      /**
       * Core API 0.3.42. ISO time after which a private message that WABP's rate limits are still
       * holding is no longer worth sending (a welcome, a reminder). WABP then posts it in
       * `privateDeliveryFallback`'s group with the person mentioned, or drops it, and audits either.
       * Paced, queued delivery is WABP's: plugins never pace private messages themselves.
       */
      deliverBy?: string | undefined;
      abortBatchOnFailure?: boolean | undefined;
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
      mentionedWids?: TemplateMessageMentions['mentionedWids'];
      inlineMentions?: TemplateMessageMentions['inlineMentions'];
      mentionAll?: TemplateMessageMentions['mentionAll'];
      groupMentions?: TemplateMessageMentions['groupMentions'];
      chatId: string;
      file: TransportFile;
      idempotencyKey?: string | undefined;
      quotePolicy?: QuotePolicy | undefined;
      quotedMessageId?: string | undefined;
      requiredRemoteChatId?: string | undefined;
      privateDeliveryFallback?: PluginActionPrivateDeliveryFallback | undefined;
    }
  | {
      type: 'message.sendMedia';
      mentionedWids?: TemplateMessageMentions['mentionedWids'];
      inlineMentions?: TemplateMessageMentions['inlineMentions'];
      mentionAll?: TemplateMessageMentions['mentionAll'];
      groupMentions?: TemplateMessageMentions['groupMentions'];
      chatId: string;
      file: TransportFile;
      idempotencyKey?: string | undefined;
      caption?: string | undefined;
      quotePolicy?: QuotePolicy | undefined;
      quotedMessageId?: string | undefined;
      waitUntilMsgSent?: boolean | undefined;
      requiredRemoteChatId?: string | undefined;
      privateDeliveryFallback?: PluginActionPrivateDeliveryFallback | undefined;
      abortBatchOnFailure?: boolean | undefined;
    }
  | {
      /**
       * Sends a WebP file as a native WhatsApp sticker. Stickers carry no
       * caption or mentions; providers that cannot send stickers reject the
       * action instead of degrading it to an image.
       */
      type: 'message.sendSticker';
      chatId: string;
      file: TransportFile;
      idempotencyKey?: string | undefined;
      quotePolicy?: QuotePolicy | undefined;
      quotedMessageId?: string | undefined;
      requiredRemoteChatId?: string | undefined;
      privateDeliveryFallback?: PluginActionPrivateDeliveryFallback | undefined;
      abortBatchOnFailure?: boolean | undefined;
    }
  | {
      /**
       * Core API 0.3.17 (60 stickers from 0.3.18): sends 1–60 WebP stickers as one native WhatsApp
       * sticker pack. Providers without pack support reject the action.
       */
      type: 'message.sendStickerPack';
      chatId: string;
      pack: StickerPackInput;
      idempotencyKey?: string | undefined;
      requiredRemoteChatId?: string | undefined;
      privateDeliveryFallback?: PluginActionPrivateDeliveryFallback | undefined;
      abortBatchOnFailure?: boolean | undefined;
    }
  | {
      /** Core API 0.3.70: sends 1–20 contact cards as one message. Providers without contact cards reject the action. */
      type: 'message.sendContacts';
      chatId: string;
      contacts: ContactCardInput[];
      idempotencyKey?: string | undefined;
      quotePolicy?: QuotePolicy | undefined;
      quotedMessageId?: string | undefined;
      requiredRemoteChatId?: string | undefined;
      privateDeliveryFallback?: PluginActionPrivateDeliveryFallback | undefined;
      abortBatchOnFailure?: boolean | undefined;
    }
  | {
      type: 'message.sendTextAndDocument';
      archiveSourceChatId?: string | undefined;
      /** Rebuild just this part after a confirmed pre-send hold. Never include bytes. */
      retryJob?: { jobName: string; payload: Record<string, unknown>; attempt: number } | undefined;
      /** Skip this archive file if WhatsApp already shared this size bundle in this batch with the same group member. */
      unlessHistoryBundleShared?: GroupHistoryMessageCount | undefined;
      mentionedWids?: TemplateMessageMentions['mentionedWids'];
      inlineMentions?: TemplateMessageMentions['inlineMentions'];
      mentionAll?: TemplateMessageMentions['mentionAll'];
      groupMentions?: TemplateMessageMentions['groupMentions'];
      chatId: string;
      text?: string | undefined;
      file: TransportFile;
      idempotencyKey?: string | undefined;
      quotePolicy?: QuotePolicy | undefined;
      quotedMessageId?: string | undefined;
      requiredRemoteChatId?: string | undefined;
      privateDeliveryFallback?: PluginActionPrivateDeliveryFallback | undefined;
      successAudit?: PluginActionAuditRecord | undefined;
      failureAudit?: PluginActionAuditRecord | undefined;
      abortBatchOnFailure?: boolean | undefined;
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
      type: 'group.addParticipantsWithHistory';
      groupWid: string;
      userWids: string[];
      selectedMessageCount: GroupHistoryMessageCount;
      autoSendInviteV4?: boolean | undefined;
      comment?: string | undefined;
      reason: string;
    }
  | {
      /** Share WhatsApp's recent history bundle with members who are already in the group. */
      type: 'group.sendHistoryBundle';
      groupWid: string;
      userWids: string[];
      selectedMessageCount: GroupHistoryMessageCount;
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
      type: 'group.setMemberTag';
      groupWid: string;
      tag: string;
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
      /** SHA-256 of the current UTF-8 description. A guarded update fails if it has changed. */
      expectedDescriptionSha256?: string | undefined;
      reason: string;
    }
  | {
      type: 'group.setAddMembersAdminsOnly';
      groupWid: string;
      enabled: boolean;
      reason: string;
    }
  | {
      /** Who can see and share the group's invite link (WhatsApp's "Invite via link or QR code"). WhatsApp may reset the link when this changes. */
      type: 'group.setInviteLinkAdminsOnly';
      groupWid: string;
      enabled: boolean;
      reason: string;
    }
  | {
      type: 'group.setMembershipApprovalMode';
      groupWid: string;
      enabled: boolean;
      reason: string;
    }
  | {
      type: 'group.setDisappearingMessages';
      groupWid: string;
      durationSeconds: number;
      reason: string;
    }
  | {
      type: 'group.setReportToAdminMode';
      groupWid: string;
      enabled: boolean;
      reason: string;
    }
  | {
      /** Who may share message history. This does not turn on WhatsApp's history-sender rollout. */
      type: 'group.setHistoryShareMode';
      groupWid: string;
      mode: GroupHistoryShareMode;
      reason: string;
    }
  | {
      type: 'group.setPicture';
      groupWid: string;
      file: TransportFile;
      reason: string;
    }
  | {
      type: 'group.deletePicture';
      groupWid: string;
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
      type: 'group.create';
      membershipApprovalMode?: boolean | undefined;
      title: string;
      participantWids: string[];
      autoSendInviteV4?: boolean | undefined;
      reason: string;
    }
  | {
      type: 'community.create';
      title: string;
      description?: string | undefined;
      reason: string;
    }
  | {
      type: 'community.createChildGroup';
      parentCommunityWid: string;
      title: string;
      participantWids: string[];
      reason: string;
    }
  | {
      type: 'community.setGroupCreateEveryoneAllowed';
      communityWid: string;
      enabled: boolean;
      reason: string;
    }
  | {
      /** Who may add members to the community. WhatsApp rejects this change on many communities. */
      type: 'community.setMemberAddEveryoneAllowed';
      communityWid: string;
      enabled: boolean;
      reason: string;
    }
  | {
      type: 'group.dismantle';
      groupWid: string;
      reason: string;
    }
  | {
      type: 'community.dismantle';
      groupWid: string;
      reason: string;
    }
  | {
      type: 'chat.delete';
      chatId: string;
      reason: string;
    }
  | {
      type: 'contact.saveToAddressBook';
      abortBatchOnFailure?: boolean | undefined;
      wid: string;
      contactName: string;
      reason: string;
      sourceGroupWid?: string | undefined;
    }
  | {
      type: 'plugin.enqueueJob';
      pluginId: string;
      jobName: string;
      executionClass?: 'interactive' | 'maintenance' | undefined;
      scopeId?: string | undefined;
      runAt: Date;
      payload: unknown;
      dedupeKey?: string | undefined;
      abortBatchOnFailure?: boolean | undefined;
    }
  | {
      /**
       * Core API 0.3.24: record a moderation standing for an identity in the executing plugin's scope.
       * Emit it before removing the identity from groups; a suspension captures the groups the identity
       * belongs to at that moment. The host decides what each standing means for its own features.
       */
      type: 'member.setStanding';
      identityId: string;
      standing: 'suspended' | 'expelled';
      caseRef: string;
      endsAt?: Date | undefined;
      reason: string;
      /** Set it so that removals later in the same batch never run when the standing was not recorded. */
      abortBatchOnFailure?: boolean | undefined;
    }
  | {
      /** Core API 0.3.24: end the standing recorded for one case. */
      type: 'member.clearStanding';
      identityId: string;
      caseRef: string;
      reason: string;
    }
  | {
      /**
       * Core API 0.3.36: confine an identity's access to a host capability inside the executing
       * plugin's scope tree to exactly `allowedChatIds`. Replaying the same `ref` updates it.
       */
      type: 'access.restrict';
      capability: import('./access-restrictions').HostAccessCapability;
      identityId: string;
      ref: string;
      allowedChatIds: string[];
      endsAt?: Date | undefined;
      reason: string;
      abortBatchOnFailure?: boolean | undefined;
    }
  | {
      /** Core API 0.3.36: end one restriction recorded by the executing plugin. */
      type: 'access.release';
      capability: import('./access-restrictions').HostAccessCapability;
      identityId: string;
      ref: string;
      reason: string;
    }
  | {
      /**
       * Core API 0.3.77: suspend an identity's use of permissions inside the executing plugin's scope tree,
       * until `endsAt` or until restored (see `./permission-suspensions`). Replaying the same `ref` updates it.
       */
      type: 'permission.suspend';
      identityId: string;
      ref: string;
      /** 1 to MAX_SUSPENDED_PERMISSIONS permissions, each declared by an installed plugin. */
      permissions: string[];
      endsAt?: Date | undefined;
      reason: string;
      abortBatchOnFailure?: boolean | undefined;
    }
  | {
      /** Core API 0.3.77: end one suspension recorded by the executing plugin. */
      type: 'permission.restore';
      identityId: string;
      ref: string;
      reason: string;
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
  'group.addParticipantsWithHistory',
  'group.sendHistoryBundle',
  'group.removeParticipant',
  'group.promoteParticipant',
  'group.demoteParticipant',
  'group.setMemberTag',
  'group.lockMessages',
  'group.unlockMessages',
  'group.lockInfo',
  'group.unlockInfo',
  'group.revokeInvite',
  'group.setSubject',
  'group.setDescription',
  'group.setAddMembersAdminsOnly',
  'group.setInviteLinkAdminsOnly',
  'group.setMembershipApprovalMode',
  'group.setDisappearingMessages',
  'group.setReportToAdminMode',
  'group.setHistoryShareMode',
  'group.setPicture',
  'group.deletePicture',
  'group.approveMembershipRequest',
  'group.rejectMembershipRequest',
  'community.unlinkGroup',
  'group.leave',
  'group.create',
  'community.create',
  'community.createChildGroup',
  'community.setGroupCreateEveryoneAllowed',
  'community.setMemberAddEveryoneAllowed',
  'group.dismantle',
  'community.dismantle',
  'chat.delete',
  'contact.saveToAddressBook',
  'member.setStanding',
  'member.clearStanding',
  'access.restrict',
  'access.release',
  'permission.suspend',
  'permission.restore'
] as const satisfies readonly PluginAction['type'][];

const KNOWN_PLUGIN_ACTION_TYPES = new Set<string>([
  'message.sendText',
  'message.sendPoll',
  'message.sendScheduledEvent',
  'message.sendDocument',
  'message.sendMedia',
  'message.sendSticker',
  'message.sendStickerPack',
  'message.sendContacts',
  'message.sendTextAndDocument',
  'message.delete',
  'message.pin',
  'message.unpin',
  'group.addParticipant',
  'group.addParticipantsWithHistory',
  'group.sendHistoryBundle',
  'group.removeParticipant',
  'group.promoteParticipant',
  'group.demoteParticipant',
  'group.setMemberTag',
  'group.lockMessages',
  'group.unlockMessages',
  'group.lockInfo',
  'group.unlockInfo',
  'group.revokeInvite',
  'group.setSubject',
  'group.setDescription',
  'group.setAddMembersAdminsOnly',
  'group.setInviteLinkAdminsOnly',
  'group.setMembershipApprovalMode',
  'group.setDisappearingMessages',
  'group.setReportToAdminMode',
  'group.setHistoryShareMode',
  'group.setPicture',
  'group.deletePicture',
  'group.approveMembershipRequest',
  'group.rejectMembershipRequest',
  'community.unlinkGroup',
  'group.leave',
  'group.create',
  'community.create',
  'community.createChildGroup',
  'community.setGroupCreateEveryoneAllowed',
  'community.setMemberAddEveryoneAllowed',
  'group.dismantle',
  'community.dismantle',
  'chat.delete',
  'contact.saveToAddressBook',
  'member.setStanding',
  'member.clearStanding',
  'access.restrict',
  'access.release',
  'permission.suspend',
  'permission.restore',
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

/**
 * Core API 0.3.44: the outcome of one action in a batch, in order. `deferred` means a group fallback was
 * queued for after the batch. Rejections and failures are also audited as plugin.action.<status>.
 */
export interface PluginActionOutcome {
  type: string;
  status: 'executed' | 'deferred' | 'rejected' | 'failed';
  reason?: string | undefined;
}
