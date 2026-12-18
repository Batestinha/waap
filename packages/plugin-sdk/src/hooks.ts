import type { NormalizedMessage, PollVoteUpdate } from './transport';
import type { MessageActor } from './message-actor';
import type { DismantleManagedGroupResult } from './group-lifecycle';
import type { PluginAction } from './actions';

/** Core API 0.3.39: a delivery the plugin planned, re-checked when it is about to be sent. */
export interface PluginDeliveryAuthorizationInput {
  kind: 'history-delivery';
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  /** The archived chat whose history is being delivered. */
  sourceChatId: string;
  recipientIdentityId: string;
  recipientWid: string;
  checkedAt: Date;
}

/**
 * Core API 0.3.78 (Bot Profiles): one of the profiles a bot uses with a person in their private chat. It comes from a
 * group the person is in (GROUP), a community they belong to (COMMUNITY), or was given to the person alone (PRIVATE).
 */
export interface PluginPrivateContext {
  profileId?: string | undefined;
  source: 'GROUP' | 'COMMUNITY' | 'PRIVATE';
  /** The unit (community or group) whose data the context uses; `direct:person:<identityId>` for a private-only profile. */
  unitId: string;
  botProfileId: string;
  /** Readable, for the person: the group, "community · profile", or the profile's name. */
  label: string;
}

export interface PluginBaseEvent {
  pluginId: string;
  /** The unit (community or group) the event belongs to; with Bot Profiles, the same as privateContext.unitId. */
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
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
  /** The message mentions this bot itself. */
  mentionsBot: boolean;
  /**
   * Core API 0.3.97, plugins that declare `crewMentions` and group messages only: it mentions a bot of the crew serving
   * the group (this bot or another, running or not). `mentionsBot` still says whether this bot itself was mentioned.
   */
  mentionsCrew?: boolean | undefined;
  /** Core API 0.3.97, with `mentionsCrew`: the stable identity ids of the crew bots mentioned, in mention order. */
  crewMentionIdentityIds?: string[] | undefined;
  isQuoteReplyToBot?: boolean | undefined;
  botIdentityId?: string | undefined;
  /** Core API 0.3.78, `private.profile.message` only: the context the person's message is handled in. */
  privateContext?: PluginPrivateContext | undefined;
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
      unitId?: string | undefined;
      profileId?: string | undefined;
      /** @deprecated Use unitId for data and profileId for settings. */
      scopeId: string;
      groupWid: string;
      groupId?: string | undefined;
    }
  | {
      /** Handler-authorized direct scope, bound to the exact originating chat. */
      unitId?: string | undefined;
      profileId?: string | undefined;
      /** @deprecated Use unitId for data and profileId for settings. */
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
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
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
  /** Only the bot this runtime runs on. `getOperatorBots` (Core API 0.3.59) lists the operator's other bots too. */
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
  /**
   * Core API 0.3.43, `membership_request` only: how the request was made, as WhatsApp says (for example
   * `invite_link`, or `non_admin_add` when a member tried to add the person; `actorIdentity` is then the
   * member who tried).
   */
  requestMethod?: string | undefined;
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

/**
 * Why the host is asking for a coverage decision.
 * - `event`: the first incoming message, vote or participant change of a group
 *   the host has not yet routed.
 * - `child-registered`: the host just learned of (or created) a linked group.
 * - `discovery`: a topology refresh observed the link.
 * - `root-changed`: the root's own links, mode or grant changed.
 * - `reconcile`: an operator- or migration-requested recomputation.
 */
export type PluginTopologyCoverageTrigger = 'event' | 'child-registered' | 'discovery' | 'root-changed' | 'reconcile';

/**
 * A bounded topology notification. The host sends it only to a plugin that an
 * operator authorized for this root, and only for a group whose observed
 * WhatsApp parent is that root. It carries no message content.
 */
export interface PluginTopologyCoverageEnvelope {
  pluginId: string;
  trigger: PluginTopologyCoverageTrigger;
  /** When true the host will not apply the decision (shadow comparison). */
  dryRun: boolean;
  child: {
    groupId: string;
    chatId: string;
    displayName?: string | undefined;
    enrollmentStatus: string;
    managementMode: 'OBSERVE' | 'ASSIST' | 'MANAGE';
    isCommunityAnnounce?: boolean | undefined;
  };
  root: {
    groupId: string;
    chatId: string;
    displayName?: string | undefined;
    managementMode: 'OBSERVE' | 'ASSIST' | 'MANAGE';
    /** Scopes the operator attached explicitly to the root. Only these can be derived. */
    attachedScopes: Array<{ scopeId: string; name: string; collectionKind: string;
      /** Core API 0.3.46: people in any of its groups count as its members. Prefer it to `collectionKind`. */
      memberCollection?: boolean | undefined }>;
  };
  receivedAt: Date;
}

/**
 * A plugin's request for derived links. The host verifies every scope against
 * the root's explicit scopes, refuses ignored or departed groups, and records
 * the plugin as the source. Returning nothing, or no scopes, withdraws this
 * plugin's derived links for the child.
 */
export interface PluginTopologyCoverageDecision {
  attachScopeIds: string[];
  /** Enroll the child if it is only discovered. Defaults to false. */
  enroll?: boolean | undefined;
  /** `inherit-root` copies the root's management mode. Defaults to `keep`. */
  managementMode?: 'inherit-root' | 'keep' | undefined;
}

export interface PluginTopologyCoveragePolicyRoot {
  groupId: string;
  chatId: string;
  displayName?: string | undefined;
}

export interface PluginTopologyCoveragePolicyState {
  enabled: boolean;
  updatedAt?: string | undefined;
}

/** An operator changed the plugin-owned coverage policy of one authorized root. */
export interface PluginTopologyCoveragePolicyChange {
  pluginId: string;
  root: PluginTopologyCoveragePolicyRoot;
  enabled: boolean;
  actorIdentityId?: string | undefined;
  changedAt: Date;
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
  /**
   * Core API 0.3.96: this job's run id, the same when the host runs it again after a crash. Pass it as a claim's owner
   * and check `durable.runOpen` instead of a lease.
   */
  runId?: string | undefined;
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

/**
 * Core API 0.3.45, subscription `scope.transferred`: the scope moved to this bot account ("Move a community",
 * a takeover). Delivered on the RECEIVING account, once the transfer is applied, and on its next start if it
 * was not running then. Delivery is at least once: handle a repeated `transferId` as a no-op. The scope ID is
 * unchanged; host rows keyed by it already follow the new account. Use it for plugin-owned state that names
 * or depends on the bot (for example a group named after the bot).
 */
export interface PluginScopeTransferredEvent extends PluginBaseEvent {
  transferId: string;
  fromRuntimeBindingId: string;
  toRuntimeBindingId: string;
  /** The bots' WhatsApp identities, when known. */
  fromBotIdentityId?: string | undefined;
  toBotIdentityId?: string | undefined;
  transferredAt: Date;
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
  /** A subscribed plugin with policy in this scope can veto a WhatsApp promotion before it is sent. */
  authorizeParticipantPromotion?(input: { scopeId: string; groupWid: string; participantWid: string }): Promise<boolean> | boolean;
  onParticipantChange?(
    event: PluginParticipantChangeEvent
  ): Promise<PluginAction[] | void> | PluginAction[] | void;
  onGroupScopeCovered?(
    event: PluginGroupScopeCoveredEvent
  ): Promise<PluginAction[] | void> | PluginAction[] | void;
  /** Core API 0.3.45, subscription `scope.transferred` (see PluginScopeTransferredEvent). */
  onScopeTransfer?(
    event: PluginScopeTransferredEvent
  ): Promise<PluginAction[] | void> | PluginAction[] | void;
  /** Pre-routing coverage decision for subscription `group.topology`. Bounded by a host timeout. */
  resolveTopologyCoverage?(
    envelope: PluginTopologyCoverageEnvelope
  ): Promise<PluginTopologyCoverageDecision | void> | PluginTopologyCoverageDecision | void;
  /** Reads the plugin-owned coverage policy for an authorized root. */
  readTopologyCoveragePolicy?(
    root: PluginTopologyCoveragePolicyRoot
  ): Promise<PluginTopologyCoveragePolicyState | void> | PluginTopologyCoveragePolicyState | void;
  /** Stores an operator's policy change for an authorized root and returns the stored state. */
  onTopologyCoveragePolicyChange?(
    change: PluginTopologyCoveragePolicyChange
  ): Promise<PluginTopologyCoveragePolicyState> | PluginTopologyCoveragePolicyState;
  /**
   * Core API 0.3.39, subscription `delivery.authorize`: asked again at send time, after the host's own
   * checks, whether a delivery this plugin planned earlier should still go out. Bounded by a host
   * timeout; a failure, a timeout or anything but `true` cancels the delivery.
   */
  authorizeDelivery?(input: PluginDeliveryAuthorizationInput): Promise<boolean> | boolean;
  onPollVote?(event: PluginPollVotePluginEvent): Promise<PluginAction[] | void> | PluginAction[] | void;
  onPluginJob?(job: PluginJobEvent): Promise<PluginAction[] | void> | PluginAction[] | void;
  onGroupDismantled?(event: PluginGroupDismantledEvent): Promise<void> | void;
}
