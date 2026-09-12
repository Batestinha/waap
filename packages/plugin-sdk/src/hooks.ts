import type { NormalizedMessage, PollVoteUpdate } from './transport';
import type { MessageActor } from './message-actor';
import type { DismantleManagedGroupResult } from './group-lifecycle';
import type { PluginAction } from './actions';

export interface PluginBaseEvent {
  pluginId: string;
  scopeId: string;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  receivedAt: Date;
}

export interface PluginMessageEvent extends PluginBaseEvent {
  message: NormalizedMessage;
  actor: MessageActor;
  actorIdentityId: string;
  actorWid: string;
  isCommandLike: boolean;
  mentionsBot: boolean;
  isQuoteReplyToBot?: boolean | undefined;
  botIdentityId?: string | undefined;
}

/**
 * Deliberately excludes message content and media metadata. Plugins that opt in
 * to private-message delivery may use this envelope only to look up a durable
 * route they already own.
 */
export interface PluginPrivateMessageRoutingEnvelope {
  pluginId: string;
  chatId: string;
  actorIdentityId: string;
  receivedAt: Date;
}

export type PluginPrivateMessageRoute =
  | {
      scopeId: string;
      groupWid: string;
      groupId?: string | undefined;
    }
  | {
      /** Handler-authorized direct scope, bound to the exact originating chat. */
      scopeId: `direct:${string}`;
      privateChatId: string;
    };

/**
 * Deliberately excludes ballot selections and delivery addresses. A plugin may
 * use the provider poll message ID and stable voter identity only to resolve a
 * durable private-ballot route it already owns.
 */
export interface PluginPrivatePollVoteRoutingEnvelope {
  pluginId: string;
  pollWaMsgId: string;
  voterIdentityId: string;
  receivedAt: Date;
}

export interface PluginPrivatePollVoteRoute {
  scopeId: string;
  groupWid: string;
  groupId?: string | undefined;
}

/**
 * An identity principal resolved by the platform before a participant event is
 * exposed to plugins. Addresses are delivery metadata only; plugins must use
 * identityId for equality, authorization, and deduplication.
 */
export interface PluginParticipantIdentity {
  identityId: string;
  displayName?: string | undefined;
  sourceWid: string;
  deliveryChatId: string;
  canonicalWid: string;
  mentionWid: string;
  addressBookWid: string;
}

export interface PluginParticipantChangeEvent extends PluginBaseEvent {
  eventId: string;
  chatId: string;
  occurredAt?: Date | undefined;
  groupDisplayName?: string | undefined;
  actorIdentity?: PluginParticipantIdentity | undefined;
  affectedIdentities: PluginParticipantIdentity[];
  botIdentityIds: string[];
  action:
    | 'join'
    | 'leave'
    | 'add'
    | 'remove'
    | 'promote'
    | 'demote'
    | 'membership_request'
    | 'membership_approved'
    | 'membership_rejected'
    | 'unknown';
}

export interface PluginGroupScopeCoveredEvent extends PluginBaseEvent {
  chatId: string;
  groupDisplayName?: string | undefined;
  source: 'community-inheritance';
  communityGroupWid?: string | undefined;
  linkedParentChatId?: string | undefined;
  previousEnrollmentStatus?: string | undefined;
  newEnrollmentStatus?: string | undefined;
  previousManagementMode?: string | undefined;
  newManagementMode?: string | undefined;
}

export interface PluginPollVotePluginEvent extends PluginBaseEvent {
  vote: PluginPollVote;
}

/**
 * A poll vote whose principal and delivery address were projected by the
 * platform identity service. Plugins must key voter state by voterIdentityId;
 * voterWid is delivery metadata only.
 */
export interface PluginPollVote extends PollVoteUpdate {
  voterIdentityId: string;
}

export interface PluginJobEvent extends PluginBaseEvent {
  jobName: string;
  payload: unknown;
  runAt: Date;
}

export type PluginGroupDismantleSource =
  | { kind: 'runtime_action'; actionId: string; reason?: string | undefined }
  | { kind: 'native_control'; controlId: string; reason?: string | undefined }
  | { kind: 'plugin_action'; pluginId: string; actionType: string; reason?: string | undefined };

export interface PluginGroupDismantledEvent extends PluginBaseEvent {
  chatId: string;
  result: DismantleManagedGroupResult;
  source?: PluginGroupDismantleSource | undefined;
}

export interface PluginRuntimeHooks {
  /** Called only after the host verifies its account identity, before workers start. */
  onRuntimeReady?(event: {
    botIdentityId: string;
    firstReadyForIdentity: boolean;
    startupBeforeWorker: boolean;
  }): Promise<void> | void;
  onShutdown?(): Promise<void> | void;
  resolvePrivateMessageRoute?(
    envelope: PluginPrivateMessageRoutingEnvelope
  ): Promise<PluginPrivateMessageRoute | void> | PluginPrivateMessageRoute | void;
  resolvePrivatePollVoteRoute?(
    envelope: PluginPrivatePollVoteRoutingEnvelope
  ): Promise<PluginPrivatePollVoteRoute | void> | PluginPrivatePollVoteRoute | void;
  onMessage?(event: PluginMessageEvent): Promise<PluginAction[] | void> | PluginAction[] | void;
  onParticipantChange?(
    event: PluginParticipantChangeEvent
  ): Promise<PluginAction[] | void> | PluginAction[] | void;
  onGroupScopeCovered?(
    event: PluginGroupScopeCoveredEvent
  ): Promise<PluginAction[] | void> | PluginAction[] | void;
  onPollVote?(event: PluginPollVotePluginEvent): Promise<PluginAction[] | void> | PluginAction[] | void;
  onPluginJob?(job: PluginJobEvent): Promise<PluginAction[] | void> | PluginAction[] | void;
  onGroupDismantled?(event: PluginGroupDismantledEvent): Promise<void> | void;
}
