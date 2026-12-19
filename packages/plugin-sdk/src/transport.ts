import type { ChatOperation, ContactOperation } from './operator-whatsapp';
import { z } from 'zod';
import type { GroupParticipantIdentityEvidence } from './participant-evidence';
import type { MessageSlotRef } from './message-slot';
export type { MessageSlotRef } from './message-slot';

export type ChatContext = 'private' | 'group';
export type OutboundAddressMode = 'pn' | 'lid' | 'direct';

export interface OutboundSendAttempt {
  addressMode: OutboundAddressMode;
  chatId: string;
  messageId?: string | undefined;
  remoteChatId?: string | undefined;
  ack?: number | undefined;
  error?: string | undefined;
}

export interface PrivateDeliveryFallback {
  chatId: string;
  mentionedWids: string[];
  quotePolicy?: QuotePolicy | undefined;
  quotedMessageId?: string | undefined;
}

export interface PrivateDeliveryFallbackResult extends PrivateDeliveryFallback {
  reason: string;
}

export interface OutboundSendResult {
  messageId?: string;
  remoteChatId?: string;
  /** Provider-authoritative acceptance time for an idempotent send receipt. */
  acceptedAt?: string | undefined;
  ack?: number;
  addressMode?: OutboundAddressMode | undefined;
  deliveryChatId?: string | undefined;
  attempts?: OutboundSendAttempt[] | undefined;
  privateDeliveryFallback?: PrivateDeliveryFallbackResult | undefined;
}

export type PollSendReceiptStatus = 'found' | 'absent' | 'unknown';

export interface PollSendReceipt {
  status: PollSendReceiptStatus;
  providerId: TransportProviderRuntimeId;
  messageId?: string | undefined;
  remoteChatId?: string | undefined;
  acceptedAt?: string | undefined;
}

export interface PollSendReceiptOptions {
  requiredProviderId?: TransportProviderRuntimeId | undefined;
}

export interface ProviderPinnedContactOptions {
  /** Require one concrete provider; the router must not consult another contact store. */
  requiredProviderId?: TransportProviderRuntimeId | undefined;
}

export interface GroupControlReadOptions {
  /** Require one concrete provider; the router must not consult another group store. */
  requiredProviderId?: TransportProviderRuntimeId | undefined;
  /** Move an operator-facing read ahead of background reconciliation work. */
  governorPriority?: 'interactive' | undefined;
  /** Cancel work that has not completed before the caller's evidence deadline. */
  signal?: AbortSignal | undefined;
}

export interface NativeUrlPreview {
  url: string;
  title: string;
  description?: string | undefined;
}

export interface SendTextOptions {
  /** Configured files and cards for this message. The text stays the body. */
  messageSlot?: MessageSlotRef | undefined;
  /** Native URL card. The configured URL must also occur in the visible text. */
  urlPreview?: NativeUrlPreview | undefined;
  /** Explicit capture exclusion; durable provenance is registered before sending. */
  sensitiveContent?: 'authentication-code' | undefined;

  /** Preserve atomic mentions and page-local recipients when splitting a rendered template. */
  inlineMentions?: boolean | undefined;
  /** Native WhatsApp all-members mention. Valid only for a group destination. */
  mentionAll?: boolean | undefined;
  /** Native group links; these do not notify every member of the referenced group. */
  groupMentions?: Array<{ groupJid: string; groupSubject: string }> | undefined;
  /** Stable logical send key. Supporting transports reuse one provider message ID on retries. */
  idempotencyKey?: string | undefined;
  /** Require one concrete provider; the router must not fall back. */
  requiredProviderId?: TransportProviderRuntimeId | undefined;
  quotePolicy?: QuotePolicy | undefined;
  quotedMessageId?: string | undefined;
  /** Body of an outgoing text message being quoted, for providers that require quote content. */
  quotedMessageText?: string | undefined;
  mentionedWids?: string[] | undefined;
  requiredRemoteChatId?: string | undefined;
  waitForServerAck?: boolean | undefined;
  deliveryAckTimeoutMs?: number | undefined;
  /** Provider-bound cutoff checked immediately before the outbound mutation. */
  notAfter?: Date | undefined;
  /** Abort the selected transport request within the caller's remaining budget. */
  requestTimeoutMs?: number | undefined;
  privateDeliveryFallback?: PrivateDeliveryFallback | undefined;
}

export type MessageDeletionResult =
  | { status: 'confirmed'; provider?: string | undefined }
  | { status: 'submitted'; provider?: string | undefined }
  | { status: 'rejected'; reason: string; provider?: string | undefined };

export interface SendMediaOptions extends SendTextOptions {
  voice?: boolean | undefined;
  gif?: boolean | undefined;
  viewOnce?: boolean | undefined;
  caption?: string | undefined;
  waitUntilMsgSent?: boolean | undefined;
  /** Deliver an image/webp file as a native sticker. Captions are not allowed. */
  sticker?: boolean | undefined;
}

export interface StickerPackInput {
  /** 1–128 characters; no path separators, dots or control characters. */
  id: string;
  name: string;
  publisher?: string | undefined;
  description?: string | undefined;
  /** 1–60 image/webp stickers; the first is also the tray icon. */
  stickers: Array<{ file: TransportFile; emojis?: string[] | undefined }>;
}

/** Core API 0.3.70: one contact card. The host writes the vCard; each phone number becomes a WhatsApp-linked TEL line. */
export interface ContactCardInput {
  /** 1–100 characters. */
  name: string;
  /** 1–5 international numbers, such as "+351 912 345 678". */
  phones: string[];
  organization?: string | undefined;
}

/** Core API 0.3.18 raised this from 30 to WhatsApp's user-created pack limit. */
export const MAX_STICKER_PACK_STICKERS = 60;

export interface SendDocumentOptions extends SendTextOptions {
  caption?: string | undefined;
}

export type QuotePolicy =
  | {
      mode: 'required';
      messageId: string;
      sourceChatId?: string | undefined;
      reason?: string | undefined;
    }
  | {
      mode: 'optional';
      messageId: string;
      sourceChatId?: string | undefined;
      reason?: string | undefined;
    }
  | {
      mode: 'none';
      reason: string;
    };

export function requiredQuotePolicy(
  messageId: string,
  sourceChatId?: string | undefined,
  reason?: string | undefined
): QuotePolicy {
  return {
    mode: 'required',
    messageId,
    ...(sourceChatId ? { sourceChatId } : {}),
    ...(reason ? { reason } : {})
  };
}

export function optionalQuotePolicy(
  messageId: string,
  sourceChatId?: string | undefined,
  reason?: string | undefined
): QuotePolicy {
  return {
    mode: 'optional',
    messageId,
    ...(sourceChatId ? { sourceChatId } : {}),
    ...(reason ? { reason } : {})
  };
}

export function quotedMessageIdFromQuotePolicy(policy?: QuotePolicy | undefined): string | undefined {
  return policy && policy.mode !== 'none' ? policy.messageId : undefined;
}

export function quotePolicyFromQuotedMessageId(
  quotedMessageId?: string | undefined,
  mode: 'optional' | 'required' = 'optional',
  sourceChatId?: string | undefined,
  reason?: string | undefined
): QuotePolicy | undefined {
  if (!quotedMessageId) {
    return undefined;
  }
  return mode === 'required'
    ? requiredQuotePolicy(quotedMessageId, sourceChatId, reason)
    : optionalQuotePolicy(quotedMessageId, sourceChatId, reason);
}

export interface ChatMessageFetchOptions {
  limit?: number | undefined;
  fromMe?: boolean | undefined;
}

export interface ObjectStateEventReadback {
  pollVotes: PollVoteEvent[];
  objectStateUpdates: ObjectStateUpdate[];
}

export interface ChatHistoryArchiveReadback extends ObjectStateEventReadback {
  messages: NormalizedMessage[];
}

export interface ObjectStateEventMutationResult {
  deleted: number;
}

export interface QuotedMessageChainOptions {
  maxDepth?: number | undefined;
  fetchLimit?: number | undefined;
  syncIfMissing?: boolean | undefined;
}

export interface ChatHistorySyncResult {
  requested: boolean;
  started: boolean;
  error?: string | undefined;
}

export interface ChatHistoryBundleInspectResult {
  chatId: string;
  scanned: number;
  validBundleMessages: number;
  invalidBundleMessages: number;
  importedHistoryMessages: number;
}

export interface ChatHistoryBundleProcessResult extends ChatHistoryBundleInspectResult {
  processedBundleMessages: number;
  failedBundleMessages: number;
  errors: string[];
}

export interface ChatHistoryPreparationOptions {
  /** Resume a bounded gap from this exact seed instead of the oldest journal entry. */
  exactAnchor?: boolean | undefined;
  syncHistory?: boolean | undefined;
  syncWaitMs?: number | undefined;
  syncMessageCount?: number | undefined;
  oldestMessage?: ChatHistorySyncSeedMessage | undefined;
}

export interface ChatHistoryPreparationResult {
  chatId: string;
  historySync?: ChatHistorySyncResult | undefined;
  historyBundles?: ChatHistoryBundleProcessResult | undefined;
}

export interface ChatHistorySyncSeedMessage {
  chatId: string;
  messageId: string;
  fromMe: boolean;
  timestamp: Date;
  senderWid?: string | undefined;
}

export interface SendPollConfig {
  /** Stable logical send key. Supporting transports reuse one provider message ID on retries. */
  idempotencyKey?: string | undefined;
  /** Explicit owner that keeps provider poll history until the matching receipt is released. */
  historyHoldOwner?: string | undefined;
  /** Require one concrete provider; the router must not fall back. */
  requiredProviderId?: TransportProviderRuntimeId | undefined;
  /** Provider-bound deadline checked immediately before the outbound mutation. */
  notAfter?: Date | undefined;
  /** Pin delivery to a previously resolved WhatsApp remote address. */
  requiredRemoteChatId?: string | undefined;
  allowMultipleAnswers?: boolean;
  messageSecret?: Uint8Array;
}

export interface GroupParticipantSnapshot {
  participants: GroupParticipant[];
  providerId: TransportProviderRuntimeId;
  observedAt: Date;
  botWid: string;
  metadata?: GroupMetadataSnapshot | undefined;
  /** Bot permissions from the same group-info read as the participant list. */
  capabilities?: GroupCapabilities | undefined;
}

export type GroupParticipantSnapshotOptions = GroupControlReadOptions;

export interface PollCharacterLimits {
  titleMaxCharacters?: number | undefined;
  optionMaxCharacters?: number | undefined;
}

export interface PollContentValidation {
  titleFits: boolean;
  optionsFit: boolean;
  limits?: PollCharacterLimits | undefined;
}

export type TransportPrivateProbeRisk = 'read-only' | 'mutation' | 'dangerous-mutation';

export type TransportPrivateProbeStatusKind = 'available' | 'degraded' | 'unsupported' | 'failed';

export interface TransportPrivateProbeStatus {
  id: string;
  risk: TransportPrivateProbeRisk;
  modules: string[];
  fallback: string;
  status: TransportPrivateProbeStatusKind;
  lastCheckedAt: string;
  detail?: string | undefined;
  lastError?: string | undefined;
  lastVerificationAt?: string | undefined;
}

export interface TransportPrivateProbeHealthReport {
  generatedAt: string;
  sessionReadyState: string;
  whatsappWebJsVersion?: string | undefined;
  whatsappWebBuild?: string | undefined;
  probes: TransportPrivateProbeStatus[];
}

export type TransportRuntimeMode = 'hybrid';
export type TransportProviderRuntimeId = string;
export type TransportProviderRole = 'primary' | 'fallback' | 'feature';
export type TransportProviderState = 'ready' | 'starting' | 'idle' | 'unavailable' | 'disconnected';
export type TransportMessageObservationKind = 'content' | 'update' | 'system';

export const chatArchiveDispositionSchema = z.enum([
  'user_content',
  'semantic_system',
  'technical_hidden',
  'unsupported_diagnostic'
]);

export type ChatArchiveDisposition = z.infer<typeof chatArchiveDispositionSchema>;

export const normalizedMessageArchiveMetadataSchema = z.object({
  version: z.literal(1),
  disposition: chatArchiveDispositionSchema,
  reason: z.string().trim().min(1).max(120).optional(),
  providerId: z.string().trim().min(1).max(80).optional(),
  observationKind: z.enum(['content', 'update', 'system']).optional(),
  sourceEventId: z.string().trim().min(1).max(512).optional(),
  mutation: z.object({
    kind: z.literal('edit'),
    occurredAt: z.string().datetime({ offset: true })
  }).strict().optional(),
  detectedObjectTypes: z.array(z.string().trim().min(1).max(120)).max(32).optional()
}).strict();

export type NormalizedMessageArchiveMetadata = z.infer<typeof normalizedMessageArchiveMetadataSchema>;

export interface TransportProviderStatus {
  providerId: TransportProviderRuntimeId;
  role: TransportProviderRole;
  ready: boolean;
  connected: boolean;
  state: TransportProviderState;
  capabilities?: string[] | undefined;
  features?: string[] | undefined;
  effectiveFeatures?: string[] | undefined;
  coveredByHigherPriorityFeatures?: string[] | undefined;
  userWid?: string | undefined;
  accountFeatures?: Record<string, boolean> | undefined;
  message?: string | undefined;
  connectionEvidence?: { lastConnectedAt?: string | undefined; lastCallbackAt?: string | undefined } | undefined;
}

export interface TransportStatusSnapshot {
  mode: TransportRuntimeMode;
  activeProviderId?: TransportProviderRuntimeId | undefined;
  fallbackActive: boolean;
  fallbackReason?: string | undefined;
  components: TransportProviderStatus[];
}

export interface TransportFile {
  filename: string;
  mimeType: string;
  buffer?: Buffer;
  path?: string;
}

export interface DownloadedMediaFile {
  role?: 'thumbnail' | 'sticker' | undefined;
  filename?: string | undefined;
  mimeType: string;
  buffer?: Buffer | undefined;
}

export interface DownloadedMedia {
  filename?: string;
  mimeType: string;
  buffer: Buffer;
  files?: DownloadedMediaFile[] | undefined;
}

export type DownloadMediaToFileResult =
  | {
      ok: true;
      filename?: string | undefined;
      mimeType: string;
      sizeBytes: number;
    }
  | {
      ok: false;
      reason: 'not-found' | 'too-large';
      sizeBytes?: number | undefined;
    };

export interface DownloadMediaToFileOptions {
  maxBytes?: number | undefined;
}

export interface KnownGroup {
  chatId: string;
  displayName: string;
}

export interface CommunityLinkedGroup extends KnownGroup {
  participantCount?: number | undefined;
  isCommunityAnnounce?: boolean | undefined;
  isDefaultSubgroup?: boolean | undefined;
  isGeneralSubgroup?: boolean | undefined;
  isHidden?: boolean | undefined;
}

export interface CommunityGroupSuggestion {
  communityJid: string;
  childGroupJid: string;
  creatorJid: string;
  creatorPnJid?: string | undefined;
}

export interface CommunityGroupSuggestionRejectionResult {
  status: 'rejected' | 'already-absent';
}

export interface CreatedGroupParticipantResult {
  statusCode?: number | undefined;
  message?: string | undefined;
  isGroupCreator: boolean;
  isInviteV4Sent: boolean;
  requiredCreatorMembershipStatus?:
    | 'initial_create_missing'
    | 'technical_retry_pending'
    | 'direct_add_pending'
    | 'invite_pending'
    | 'privacy_invite_delivery_uncertain'
    | 'privacy_action_required'
    | 'provider_rejection'
    | 'outcome_ambiguous'
    | 'direct_add_not_observed'
    | 'membership_confirmed'
    | undefined;
}

export interface AddParticipantResult {
  participantWid: string;
  status: 'added' | 'invited';
  statusCode?: number | undefined;
  message?: string | undefined;
  isInviteV4Sent: boolean;
}

/**
 * Durable, provider-owned result for the single required-creator mutation.
 * `outcome_ambiguous` is fail-closed: the provider durably claimed the
 * idempotency key but cannot prove the external mutation's result, so callers
 * must never submit it again.
 */
export interface RequiredGroupCreatorAddResult {
  /** Stable platform identity. Absent only on immutable pre-migration completed receipts. */
  creatorIdentityId?: string | undefined;
  /** Exact normalized PN/LID target frozen before the provider execution fence. */
  providerWid: string;
  /** Raw aliases from the provider's actual single participant-result row. IAS owns correlation. */
  providerObservation?: {
    jid: string;
    phoneNumber?: string | undefined;
    lid?: string | undefined;
  } | undefined;
  status: 'added' | 'invited' | 'action_required' | 'outcome_ambiguous';
  statusCode?: number | undefined;
  message?: string | undefined;
  actionReason?: 'privacy_restriction' | 'provider_rejection' | undefined;
  inviteDeliveryStatus?: 'sent' | 'failed_before_send' | 'outcome_uncertain' | undefined;
  isInviteV4Sent: boolean;
  replayed: boolean;
}

export type RequiredGroupCreatorAddClaimMode = 'create_or_rearm' | 'rearm_existing_only';

export type RequiredGroupCreatorAddClaim =
  | {
      status: 'absent';
    }
  | {
      status: 'claimed_pre_execute';
      creatorIdentityId: string;
      /** Frozen target; execute must echo this value rather than its newly resolved alias. */
      providerWid: string;
      claimToken: string;
    }
  | {
      status: 'completed';
      creatorIdentityId?: string | undefined;
      providerWid: string;
      result: RequiredGroupCreatorAddResult;
    }
  | {
      status: 'executing_ambiguous';
      creatorIdentityId?: string | undefined;
      providerWid: string;
      message: string;
    };

export interface CreatedGroup {
  chatId: string;
  title: string;
  participants: Record<string, CreatedGroupParticipantResult>;
}

export interface RequiredCreatorBinding {
  identityId: string;
  participantWid: string;
  evidenceDigest: string;
}

/**
 * Durable creator reference read before current IAS evidence is hydrated.
 * Only the creator-reconcile boundary may accept a missing digest; every
 * returned managed subgroup carries a strict current RequiredCreatorBinding.
 */
export interface PersistedRequiredCreatorReference {
  identityId: string;
  participantWid: string;
  evidenceDigest?: string | undefined;
}

export interface ManagedCommunitySubgroup extends CreatedGroup {
  requiredCreator: RequiredCreatorBinding;
}

/**
 * Exact child returned by the atomic linked-parent create boundary. It remains
 * a provisioning candidate until the caller checkpoints it, reconciles the
 * creator/settings, and verifies the parent under the transport's durable
 * readback-only link fence.
 */
export interface CreatedCommunitySubgroupCandidate extends ManagedCommunitySubgroup {
  intendedParentCommunityJid: string;
}

export type CommunitySubgroupLinkProbeBlockerCode =
  | 'connected_identity_unavailable'
  | 'child_metadata_unreadable'
  | 'child_metadata_mismatch'
  | 'child_is_community'
  | 'child_linked_elsewhere'
  | 'child_bot_not_participant'
  | 'child_bot_not_admin'
  | 'required_participant_missing'
  | 'parent_metadata_unreadable'
  | 'parent_metadata_mismatch'
  | 'parent_not_community'
  | 'parent_bot_not_participant'
  | 'parent_bot_not_admin';

export interface CommunitySubgroupLinkProbeBlocker {
  code: CommunitySubgroupLinkProbeBlockerCode;
  message: string;
}

export interface CommunitySubgroupLinkGroupProbe {
  requestedJid: string;
  observedJid: string | null;
  subject: string | null;
  isCommunity: boolean | null;
  isCommunityAnnounce: boolean | null;
  linkedParent: string | null;
  addressingMode: string | null;
  joinApprovalMode: boolean | null;
  participants: readonly {
    jid: string;
    lid?: string | undefined;
    phoneNumber?: string | undefined;
  }[];
  botParticipantJid: string | null;
  botIsAdmin: boolean | null;
  botIsSuperAdmin: boolean | null;
  metadataError: string | null;
}

export interface CommunitySubgroupLinkProbe {
  observedAt: string;
  childGroupJid: string;
  parentCommunityJid: string;
  readyForMutation: boolean;
  blockers: readonly CommunitySubgroupLinkProbeBlocker[];
  child: CommunitySubgroupLinkGroupProbe;
  parent: CommunitySubgroupLinkGroupProbe;
  expectedParticipantIdentities: readonly {
    identityId: string;
    evidenceDigest: string;
    providerJid: string;
  }[];
  missingExpectedParticipantIdentityIds: readonly string[];
  pendingInviteV4: {
    serverQueryable: false;
    source: 'client_store_only';
  };
}

export interface CommunitySubgroupLinkRearmResult {
  childGroupJid: string;
  parentCommunityJid: string;
  recoveryDisposition: 'mutation_allowed';
  mutationDisposition: 'not_attempted';
  evidence: {
    attempt: 1;
    childParentCommunityJid: null;
    parentListsChild: false;
  };
}

export interface CommunityPendingInviteV4ClearResult {
  childGroupJid: string;
  participants: readonly {
    identityId: string;
    requestedWid: string;
    observed: {
      jid: string;
      lid?: string | undefined;
      phoneNumber?: string | undefined;
    };
    status: 'revoked' | 'already_absent';
  }[];
}

export interface CommunitySubgroupLinkOptions {
  /**
   * Managed subgroup creation already submits linked_parent atomically. Its
   * completion/recovery path may verify that relationship, but must never
   * fall back to a standalone <links> mutation when provider readback lags.
   */
  mutationPolicy?: 'allow' | 'verify_only' | undefined;
  hidden?: boolean | undefined;
}

/** Exact provider target frozen by a prior invite-v4 result, with IAS evidence for correlation. */
export interface PendingInviteV4ProviderEvidence {
  participantEvidence: GroupParticipantIdentityEvidence;
  providerWid: string;
}

export type GroupHistoryMessageCount = 25 | 50 | 100;

export interface AddParticipantsWithHistoryOptions {
  selectedMessageCount: GroupHistoryMessageCount;
  autoSendInviteV4?: boolean | undefined;
  comment?: string | undefined;
}

export interface AddParticipantWithHistoryResult {
  participantWid: string;
  code?: number | undefined;
  message?: string | undefined;
  isInviteV4Sent: boolean;
  historyRequested: boolean;
}

export interface AddParticipantsWithHistoryResult {
  chatId: string;
  participants: AddParticipantWithHistoryResult[];
  history?: {
    selectedMessageCount: GroupHistoryMessageCount;
    requestedParticipantWids: string[];
    historyReceiverCount: number;
    nonHistoryReceiverCount: number;
  } | undefined;
}

export interface CreatedCommunity {
  chatId: string;
  title: string;
  description?: string | undefined;
  announcementGroupChatId?: string | undefined;
}

export interface CreateGroupOptions {
  messageTimer?: number | undefined;
  autoSendInviteV4?: boolean | undefined;
  comment?: string | undefined;
  memberAddMode?: boolean | undefined;
  membershipApprovalMode?: boolean | undefined;
  isRestrict?: boolean | undefined;
  isAnnounce?: boolean | undefined;
}

export interface CreateCommunityOptions {
  description?: string | undefined;
}

/** Who may share a group's message history when WhatsApp offers that choice. This is not the history-sender rollout flag. */
export type GroupHistoryShareMode = 'all_member_share' | 'admin_share';

export type GroupSettingsField =
  | 'description'
  | 'disappearing_messages'
  | 'info_admins_only'
  | 'messages_admins_only'
  | 'add_members_admins_only'
  | 'invite_link_admins_only'
  | 'membership_approval';

export interface GroupSettingsPatch {
  description?: string | undefined;
  disappearingMessagesSeconds?: number | undefined;
  infoAdminsOnly?: boolean | undefined;
  messagesAdminsOnly?: boolean | undefined;
  addMembersAdminsOnly?: boolean | undefined;
  inviteLinkAdminsOnly?: boolean | undefined;
  membershipApproval?: boolean | undefined;
}

export interface GroupSettingsReconciliationResult {
  changedFields: GroupSettingsField[];
  unchangedFields: GroupSettingsField[];
}

export type JsonValue =
  | string
  | number
  | boolean
  | null
  | JsonValue[]
  | { [key: string]: JsonValue };

const optionalPayloadTextSchema = z.string().trim().min(1).optional();
const optionalPayloadTimestampSchema = z.string().datetime({ offset: true }).optional();
const safePayloadUrlSchema = z.string().url().refine((value) => {
  const protocol = new URL(value).protocol;
  return protocol === 'http:' || protocol === 'https:';
}, 'Expected an HTTP or HTTPS URL');

const normalizedLocationShape = {
  latitude: z.number().finite().min(-90).max(90).optional(),
  longitude: z.number().finite().min(-180).max(180).optional(),
  name: optionalPayloadTextSchema,
  address: optionalPayloadTextSchema,
  description: optionalPayloadTextSchema,
  url: safePayloadUrlSchema.optional(),
  accuracyMeters: z.number().finite().nonnegative().optional(),
  speedMetersPerSecond: z.number().finite().nonnegative().optional(),
  headingDegrees: z.number().finite().min(0).max(360).optional()
} as const;

export const normalizedLocationSchema = z.object(normalizedLocationShape).strict();

export const normalizedMessagePayloadSchema = z.discriminatedUnion('kind', [
  z.object({
    version: z.literal(1),
    kind: z.literal('poll'),
    poll: z.object({
      question: z.string().trim().min(1),
      options: z.array(z.object({
        id: z.string().trim().min(1),
        name: z.string().trim().min(1),
        ordinal: z.number().int().positive()
      }).strict()),
      selectableOptionsCount: z.number().int().nonnegative(),
      endsAt: optionalPayloadTimestampSchema,
      pollType: optionalPayloadTextSchema,
      allowAddOption: z.boolean(),
      hideParticipantName: z.boolean()
    }).strict()
  }).strict(),
  z.object({
    version: z.literal(1),
    kind: z.literal('event'),
    event: z.object({
      title: z.string().trim().min(1),
      description: optionalPayloadTextSchema,
      startsAt: optionalPayloadTimestampSchema,
      endsAt: optionalPayloadTimestampSchema,
      location: normalizedLocationSchema.optional(),
      joinLink: safePayloadUrlSchema.optional(),
      cancelled: z.boolean(),
      extraGuestsAllowed: z.boolean(),
      reminderOffsetSeconds: z.number().int().nonnegative().optional()
    }).strict()
  }).strict(),
  z.object({
    version: z.literal(1),
    kind: z.literal('location'),
    location: z.object({
      ...normalizedLocationShape,
      live: z.boolean(),
      sequenceNumber: z.number().int().nonnegative().optional()
    }).strict()
  }).strict(),
  z.object({
    version: z.literal(1),
    kind: z.literal('contacts'),
    contacts: z.array(z.object({
      displayName: optionalPayloadTextSchema,
      phones: z.array(z.string().trim().min(1)),
      vcard: optionalPayloadTextSchema,
      selfContact: z.boolean()
    }).strict())
  }).strict(),
  z.object({
    version: z.literal(1),
    kind: z.literal('interactive_response'),
    response: z.object({
      controlType: z.enum(['button', 'list', 'template']),
      selectedId: optionalPayloadTextSchema,
      selectedLabel: optionalPayloadTextSchema,
      selectedIndex: z.number().int().nonnegative().optional()
    }).strict()
  }).strict(),
  z.object({
    version: z.literal(1),
    kind: z.literal('sticker_pack'),
    stickerPack: z.object({
      name: optionalPayloadTextSchema,
      publisher: optionalPayloadTextSchema,
      description: optionalPayloadTextSchema,
      caption: optionalPayloadTextSchema,
      thumbnailFileName: optionalPayloadTextSchema,
      stickers: z.array(z.object({
        fileName: z.string().trim().min(1),
        emoji: optionalPayloadTextSchema,
        animated: z.boolean().optional(),
        lottie: z.boolean().optional()
      }).strict())
    }).strict()
  }).strict(),
  z.object({
    version: z.literal(1),
    kind: z.literal('video_note')
  }).strict(),
  z.object({
    version: z.literal(1),
    kind: z.literal('prompt'),
    prompt: z.object({
      controlType: z.enum(['buttons', 'list', 'template', 'interactive']),
      title: optionalPayloadTextSchema,
      text: optionalPayloadTextSchema,
      footer: optionalPayloadTextSchema,
      actionLabel: optionalPayloadTextSchema,
      options: z.array(z.string().trim().min(1))
    }).strict()
  }).strict(),
  z.object({
    version: z.literal(1),
    kind: z.literal('group_invite'),
    groupInvite: z.object({
      groupName: optionalPayloadTextSchema,
      caption: optionalPayloadTextSchema,
      thumbnailFileName: optionalPayloadTextSchema
    }).strict()
  }).strict(),
  z.object({
    version: z.literal(1),
    kind: z.literal('call_log'),
    callLog: z.object({
      callType: z.enum(['voice', 'video']),
      outcome: optionalPayloadTextSchema,
      durationSeconds: z.number().int().nonnegative().optional()
    }).strict()
  }).strict(),
  z.object({
    version: z.literal(1),
    kind: z.literal('scheduled_call'),
    scheduledCall: z.object({
      title: optionalPayloadTextSchema,
      scheduledAt: optionalPayloadTimestampSchema
    }).strict()
  }).strict(),
  z.object({
    version: z.literal(1),
    kind: z.literal('product'),
    product: z.object({
      title: optionalPayloadTextSchema,
      description: optionalPayloadTextSchema,
      price: optionalPayloadTextSchema
    }).strict()
  }).strict(),
  z.object({
    version: z.literal(1),
    kind: z.literal('order'),
    order: z.object({
      title: optionalPayloadTextSchema,
      message: optionalPayloadTextSchema,
      itemCount: z.number().int().nonnegative().optional(),
      status: optionalPayloadTextSchema,
      price: optionalPayloadTextSchema,
      thumbnailFileName: optionalPayloadTextSchema
    }).strict()
  }).strict()
]);

export type NormalizedLocation = z.infer<typeof normalizedLocationSchema>;
export type NormalizedMessagePayload = z.infer<typeof normalizedMessagePayloadSchema>;

export function parseNormalizedMessagePayload(payload: unknown): NormalizedMessagePayload {
  return normalizedMessagePayloadSchema.parse(payload) as NormalizedMessagePayload;
}

export function validateNormalizedMessagePayload(payload: unknown): payload is NormalizedMessagePayload {
  return normalizedMessagePayloadSchema.safeParse(payload).success;
}

export interface NormalizedMessageMediaMetadata {
  filename?: string | undefined;
  mimeType?: string | undefined;
  sizeBytes?: number | undefined;
  width?: number | undefined;
  height?: number | undefined;
  durationSeconds?: number | undefined;
}

export interface GroupMetadataSnapshot {
  chatId: string;
  displayName?: string | undefined;
  linkedParent?: string | undefined;
  isCommunity?: boolean | undefined;
  isCommunityAnnounce?: boolean | undefined;
  isHidden?: boolean | undefined;
  isGeneralSubgroup?: boolean | undefined;
  metadataKeys: string[];
  source: 'chat.groupMetadata' | 'pupPage.WWebJS.getChatModel' | 'pupPage.groupMetadataCollection' | 'whatsmeow.GetGroupInfo' | 'not-found';
  raw?: JsonValue | undefined;
}

export interface KnownContact {
  wid: string;
  displayName?: string | undefined;
  firstName?: string | undefined;
}

export interface WhatsAppUserProfileNames {
  wid: string;
  pushName?: string | undefined;
  username?: string | undefined;
}

export interface KnownChat {
  chatId: string;
  displayName?: string | undefined;
  context: ChatContext;
  lastMessageAt?: Date | undefined;
}

export interface GroupParticipant {
  wid: string;
  memberTag?: string | undefined;
  displayName?: string;
  isAdmin: boolean;
  isSuperAdmin: boolean;
  /**
   * Core API 0.3.46: set when the live read failed (e.g. WhatsApp's group-control cooldown) and this comes from the
   * roster the runtime last synced, at this time. Super-admins are not known there (always false).
   */
  snapshotAt?: string | undefined;
}

export interface GroupCapabilities {
  botIsMember: boolean;
  botIsAdmin: boolean;
  botIsSuperAdmin: boolean;
  canSend: boolean;
  canChangeInfo: boolean;
  canAddMembers: boolean;
  canRemoveMembers: boolean;
  canPromoteDemote: boolean;
  canDeleteMessages: boolean;
  canApproveMembers: boolean;
  canManageInvite: boolean;
  canSetSubject: boolean;
  canSetDescription: boolean;
}

export interface ScheduledEventInput {
  title: string;
  description?: string | undefined;
  location?: string | undefined;
  startsAt: Date;
  endsAt?: Date | undefined;
  timezone: string;
  /** A WhatsApp call link WhatsApp creates for the event. Absent: no call link. */
  call?: 'voice' | 'video' | undefined;
  /** Stable request key for retrying the same event. */
  idempotencyKey?: string | undefined;
  /** Let the people going bring guests. */
  extraGuestsAllowed?: boolean | undefined;
}

export interface PollVoteSelection {
  id?: string | undefined;
  name?: string | undefined;
  number?: number | undefined;
}

export interface PollVoteSnapshot {
  sourceWaMsgId?: string | undefined;
  pollWaMsgId: string;
  pollChatId?: string | undefined;
  voterWid: string;
  fromMe?: boolean | undefined;
  selectedOptions: PollVoteSelection[];
  selectedOptionIds: string[];
  selectedOptionNames: string[];
  selectedOptionNumbers: number[];
  interactedAt?: Date | undefined;
  /** First durable platform receipt for this WhatsApp update source. */
  receivedAt?: Date | undefined;
}

/**
 * A provider-observed poll update that can be placed on a chronological
 * timeline. Unlike a current-state poll snapshot, its source is the real
 * WhatsApp update-message ID.
 */
export interface PollVoteEvent extends PollVoteSnapshot {
  sourceWaMsgId: string;
}

export function isPollVoteEvent(vote: PollVoteSnapshot): vote is PollVoteEvent {
  return typeof vote.sourceWaMsgId === 'string' && vote.sourceWaMsgId.trim().length > 0;
}

/**
 * Poll consumers historically called the current per-voter state an update.
 * Keep that domain-facing name while event-producing APIs use PollVoteEvent.
 */
export type PollVoteUpdate = PollVoteSnapshot;

export const objectStateUpdatePayloadSchema = z.discriminatedUnion('kind', [
  z.object({
    version: z.literal(1),
    kind: z.literal('event_response'),
    response: z.enum(['going', 'not_going', 'maybe']),
    guestCount: z.number().int().nonnegative().optional()
  }).strict(),
  z.object({
    version: z.literal(1),
    kind: z.literal('live_location'),
    location: z.object({
      latitude: z.number().finite().min(-90).max(90),
      longitude: z.number().finite().min(-180).max(180),
      accuracyMeters: z.number().finite().nonnegative().optional(),
      speedMetersPerSecond: z.number().finite().nonnegative().optional(),
      headingDegrees: z.number().finite().min(0).max(360).optional(),
      sequenceNumber: z.number().int().nonnegative().optional()
    }).strict()
  }).strict()
]);

const objectStateOccurredAtSchema = z.union([
  z.date(),
  z.string().datetime({ offset: true })
]).transform((value) => value instanceof Date ? value : new Date(value));

export const objectStateUpdateSchema = z.object({
  sourceWaMsgId: z.string().trim().min(1),
  targetWaMsgId: z.string().trim().min(1),
  chatId: z.string().trim().min(1),
  actorWid: z.string().trim().min(1).optional(),
  occurredAt: objectStateOccurredAtSchema,
  removed: z.boolean(),
  payload: objectStateUpdatePayloadSchema
}).strict().superRefine((update, ctx) => {
  if (update.payload.kind === 'event_response' && !update.actorWid) {
    ctx.addIssue({
      code: z.ZodIssueCode.custom,
      path: ['actorWid'],
      message: 'Event responses require an actor'
    });
  }
});

export type ObjectStateUpdatePayload = z.infer<typeof objectStateUpdatePayloadSchema> & JsonValue;
export type ObjectStateUpdate = z.output<typeof objectStateUpdateSchema>;

export function parseObjectStateUpdate(value: unknown): ObjectStateUpdate {
  return objectStateUpdateSchema.parse(value);
}

export function validateObjectStateUpdate(value: unknown): boolean {
  return objectStateUpdateSchema.safeParse(value).success;
}

export type PollVoteReadbackCoverage = 'complete' | 'incomplete';

export interface PollVoteReadbackOptions {
  asOf?: Date | undefined;
}

export interface PollVoteReadback {
  pollWaMsgId: string;
  coverage: PollVoteReadbackCoverage;
  source: string;
  votes: PollVoteSnapshot[];
  /** Provider receipt watermark through which an historical read is authoritative. */
  completeThrough?: Date | undefined;
  reason?: string | undefined;
}

export interface ArchiveShadowDeleteInput {
  messageIds?: string[] | undefined;
  chatIds?: string[] | undefined;
}

export interface ArchiveShadowMutationResult {
  deleted: number;
  pollCreations: number;
  objectStateEvents: number;
}

export interface NormalizedMessageLink {
  raw: string;
  url: string;
  hostname?: string | undefined;
}

export interface NormalizedMessageSnapshot {
  authorWid?: string | undefined;
  type: string;
  body: string;
  hasMedia: boolean;
  media?: NormalizedMessageMediaMetadata | undefined;
}

export interface NormalizedMessageReply {
  messageId: string;
  snapshot?: NormalizedMessageSnapshot | undefined;
}

export interface NormalizedMessageMention {
  wid: string;
  token: string;
  start?: number | undefined;
  length?: number | undefined;
}

export function mentionWids(
  message: Pick<NormalizedMessage, 'mentions'> | { mentions?: readonly NormalizedMessageMention[] | undefined }
): string[] {
  return [...new Set((message.mentions ?? []).map((mention) => mention.wid.trim()).filter(Boolean))];
}

export function mentionsFromWids(
  wids: readonly string[],
  body = ''
): NormalizedMessageMention[] {
  const mentions: NormalizedMessageMention[] = [];
  for (const wid of [...new Set(wids.map((value) => value.trim()).filter(Boolean))]) {
    const local = wid.split('@')[0]?.split(':')[0] ?? wid;
    const token = `@${local}`;
    const start = body.indexOf(token);
    mentions.push({
      wid,
      token,
      ...(start >= 0 ? { start, length: token.length } : {})
    });
  }
  return mentions;
}

export interface NormalizedMessageReaction {
  targetMessageId: string;
  emoji: string;
  removed: boolean;
  senderTimestamp?: Date | undefined;
}

export interface NormalizedMessage {
  id: string;
  chatId: string;
  authorWid: string;
  senderWid: string;
  senderDisplayName?: string | undefined;
  fromMe: boolean;
  /** A live authenticated self-message from the WhatsApp account's primary phone. */
  fromPrimaryPhone?: boolean | undefined;
  timestamp: Date;
  type: string;
  body: string;
  payload?: NormalizedMessagePayload | undefined;
  hasMedia: boolean;
  media?: NormalizedMessageMediaMetadata | undefined;
  links: NormalizedMessageLink[];
  isForwarded?: boolean | undefined;
  isHistoryMessage?: boolean | undefined;
  historyBundleMessageId?: string | undefined;
  historyBundleSenderWid?: string | undefined;
  isEditedAfterReceivedAsHistory?: boolean | undefined;
  mediaMimeType?: string | undefined;
  replyTo?: NormalizedMessageReply | undefined;
  mentions: NormalizedMessageMention[];
  reaction?: NormalizedMessageReaction | undefined;
  context: ChatContext;
  transportProviderId?: TransportProviderRuntimeId | undefined;
  archive?: NormalizedMessageArchiveMetadata | undefined;
  raw?: unknown | undefined;
}

export interface TransportMessageObservation {
  sourceEventId: string;
  kind: TransportMessageObservationKind;
  message: NormalizedMessage;
  processingReceiptStatus?: 'completed' | 'suppressed' | undefined;
  processingReceiptReason?: string | undefined;
}

export interface NormalizedParticipantChangeEvent {
  id: string;
  chatId: string;
  actorWid?: string | undefined;
  affectedWids: string[];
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
  timestamp: Date;
  /** Membership requests: how it was made, as WhatsApp says (for example `invite_link`, `non_admin_add`). */
  requestMethod?: string | undefined;
  /** Membership requests: names of the attributes WhatsApp sent (diagnostics; never values). */
  requestAttributeKeys?: string[] | undefined;
  raw?: unknown | undefined;
}

export interface TransportReadyInfo {
  displayName?: string | undefined;
  providerId?: TransportProviderRuntimeId | undefined;
}

export interface TransportEventHandlers {
  onQrCode?(qr: TransportQrCode): Promise<void> | void;
  onPairingCode?(code: string, providerId?: TransportProviderRuntimeId): Promise<void> | void;
  onPairingCodeError?(message: string): Promise<void> | void;
  onReady?(botWid: string, info?: TransportReadyInfo): Promise<void> | void;
  onDisconnected?(reason: string): Promise<void> | void;
  onMessage?(observation: TransportMessageObservation): Promise<void> | void;
  onPollVote?(vote: PollVoteEvent): Promise<void> | void;
  onObjectStateUpdate?(update: ObjectStateUpdate): Promise<void> | void;
  onParticipantChange?(event: NormalizedParticipantChangeEvent): Promise<void> | void;
}

export interface TransportQrCode {
  value: string;
  receivedAt: string;
  matrix: string[];
  providerId?: TransportProviderRuntimeId | undefined;
}

export interface TransportPairingCode {
  code: string;
  upstreamAccepted: true;
  acceptedAt: string;
  acceptanceSource: string;
  acceptanceReference?: string | undefined;
}

export type ProfilePictureResult =
  | ({ status: 'found' } & DownloadedMedia)
  | { status: 'absent' }
  | { status: 'unavailable' };

export interface TransportAdapter {
  operateContact?(wid: string, operation: ContactOperation): Promise<unknown>;
  operateChat?(chatId: string, operation: ChatOperation): Promise<unknown>;
  start(handlers: TransportEventHandlers): Promise<void>;
  stop(): Promise<void>;
  getTransportStatus?(): Promise<TransportStatusSnapshot>;
  getPrimaryProviderId?(): TransportProviderRuntimeId | undefined;
  setPrimaryProviderId?(providerId: TransportProviderRuntimeId): Promise<void>;
  prepareLink?(): Promise<void>;
  requestPairingCode?(phoneNumber?: string, showNotification?: boolean, intervalMs?: number): Promise<TransportPairingCode | void>;
  requestProviderPairingCode?(
    providerId: TransportProviderRuntimeId,
    phoneNumber?: string,
    showNotification?: boolean,
    intervalMs?: number
  ): Promise<string | void>;
  requestProviderQrCode?(providerId: TransportProviderRuntimeId): Promise<void>;
  requestProviderUnpair?(providerId: TransportProviderRuntimeId): Promise<void>;
  unpair?(): Promise<void>;
  sendText(chatId: string, text: string, options?: SendTextOptions): Promise<OutboundSendResult>;
  sendPoll(
    chatId: string,
    question: string,
    options: string[],
    config?: SendPollConfig
  ): Promise<OutboundSendResult>;
  getPollSendReceipt?(
    chatId: string,
    idempotencyKey: string,
    options?: PollSendReceiptOptions
  ): Promise<PollSendReceipt>;
  releasePollSendReceipt?(
    chatId: string,
    idempotencyKey: string,
    historyHoldOwner: string,
    options?: PollSendReceiptOptions
  ): Promise<boolean>;
  releasePollSendReceiptsByOwner?(
    historyHoldOwner: string,
    options?: PollSendReceiptOptions
  ): Promise<number>;
  reactivatePollSendHistoryOwner?(
    historyHoldOwner: string,
    options?: PollSendReceiptOptions
  ): Promise<boolean>;
  getPrivateProbeStatuses?(options?: { startIfIdle?: boolean }): Promise<TransportPrivateProbeHealthReport>;
  getPollVotes(pollWaMsgId: string, options?: PollVoteReadbackOptions): Promise<PollVoteReadback>;
  deleteArchiveShadows?(input: ArchiveShadowDeleteInput): Promise<ArchiveShadowMutationResult>;
  pruneArchiveShadows?(before: Date, limit?: number): Promise<ArchiveShadowMutationResult>;
  syncChatHistory?(chatId: string): Promise<boolean>;
  prepareChatHistoryForArchive(chatId: string, options?: ChatHistoryPreparationOptions): Promise<ChatHistoryPreparationResult>;
  getChatMessages(chatId: string, options?: ChatMessageFetchOptions): Promise<NormalizedMessage[]>;
  getChatHistoryForArchive?(chatId: string, options?: ChatMessageFetchOptions): Promise<ChatHistoryArchiveReadback>;
  getPendingObjectStateUpdates?(limit?: number): Promise<ObjectStateEventReadback>;
  acknowledgeObjectStateUpdates?(sourceWaMsgIds: string[]): Promise<ObjectStateEventMutationResult>;
  getQuotedMessageChain?(message: NormalizedMessage, options?: QuotedMessageChainOptions): Promise<NormalizedMessage[]>;
  sendMedia(chatId: string, file: TransportFile, options?: SendMediaOptions): Promise<OutboundSendResult>;
  /**
   * Sends 1–60 WebP stickers as one native WhatsApp sticker pack (whatsmeow only).
   * From core API 0.3.19 the host resizes and recompresses stickers to WhatsApp's
   * pack rules (512x512, 100 KB still / 500 KB animated) before sending.
   */
  sendStickerPack?(chatId: string, pack: StickerPackInput, options?: SendTextOptions): Promise<OutboundSendResult>;
  /**
   * Core API 0.3.70: sends 1–20 contact cards as one WhatsApp contact message (whatsmeow only). Providers without
   * contact cards reject it instead of degrading it to text.
   */
  sendContacts?(chatId: string, contacts: ContactCardInput[], options?: SendTextOptions): Promise<OutboundSendResult>;
  sendDocument(chatId: string, file: TransportFile, options?: SendDocumentOptions): Promise<OutboundSendResult>;
  downloadMedia(messageId: string): Promise<DownloadedMedia | null>;
  downloadMediaToFile?(
    messageId: string,
    destinationPath: string,
    options?: DownloadMediaToFileOptions
  ): Promise<DownloadMediaToFileResult>;
  downloadProfilePicture?(wid: string): Promise<DownloadedMedia | null>;
  readProfilePicture?(wid: string): Promise<ProfilePictureResult>;
  deleteMessage(messageId: string): Promise<MessageDeletionResult>;
  markMessageRead?(messageId: string, readAt: Date): Promise<void>;
  editMessage?(messageId: string, text: string, options?: SendTextOptions): Promise<void>;
  pinMessage(messageId: string, durationSeconds: number): Promise<void>;
  unpinMessage(messageId: string): Promise<void>;
  getCurrentBotWid(): Promise<string>;
  setAccountDisplayName(displayName: string): Promise<void>;
  getContactAliases(wid: string): Promise<string[]>;
  getKnownGroups(): Promise<KnownGroup[]>;
  getCommunityLinkedGroups(parentCommunityJid: string): Promise<CommunityLinkedGroup[]>;
  listCommunityGroupSuggestions(
    communityJid: string,
    joinedSubgroupHintJid: string
  ): Promise<CommunityGroupSuggestion[]>;
  rejectCommunityGroupSuggestion(
    suggestion: CommunityGroupSuggestion,
    joinedSubgroupHintJid: string
  ): Promise<CommunityGroupSuggestionRejectionResult>;
  getKnownContacts(): Promise<KnownContact[]>;
  getUserProfileNames(wids: string[]): Promise<WhatsAppUserProfileNames[]>;
  isKnownContact(wid: string, options?: ProviderPinnedContactOptions): Promise<boolean>;
  saveContactToAddressBook(wid: string, contactName: string, profile?: {
    firstName: string;
    syncToAddressBook?: boolean | undefined;
  }): Promise<void>;
  /**
   * Adds (or removes) 1–30 WebP stickers to the bot account's favourite stickers,
   * the sticker collection WhatsApp syncs to all of the account's devices (whatsmeow only).
   */
  listFavoriteStickers?(offset?:number):Promise<{items:Array<{id:string;mimeType:string;width:number;height:number}>;hasMore:boolean;nextOffset:number;total:number}>;
  getFavoriteSticker?(id:string):Promise<DownloadedMedia>;
  setFavoriteStickers?(files: TransportFile[], favorite: boolean): Promise<{ count: number }>;
  /**
   * Core API 0.3.21: reports one WhatsApp app state collection (for example `regular_low`,
   * which holds favourite stickers) and the last repair requested from the primary phone,
   * so the host can tell when a repair is still waiting for the phone (whatsmeow only).
   */
  getAppStateStatus?(collection: string): Promise<TransportAppStateStatus>;
  createGroup(title: string, participantWids: string[], options?: CreateGroupOptions): Promise<CreatedGroup>;
  createCommunitySubgroupCandidate(
    title: string,
    parentCommunityJid: string,
    creatorEvidence: GroupParticipantIdentityEvidence,
    membershipApprovalMode?: boolean,
    options?: { hidden?: boolean | undefined }
  ): Promise<CreatedCommunitySubgroupCandidate>;
  createCommunity(title: string, options?: CreateCommunityOptions): Promise<CreatedCommunity>;
  deactivateCommunity(chatId: string): Promise<void>;
  getGroupMetadataSnapshot(chatId: string, options?: GroupControlReadOptions): Promise<GroupMetadataSnapshot>;
  getGroupParticipants(chatId: string, options?: GroupControlReadOptions): Promise<GroupParticipant[]>;
  getGroupParticipantSnapshot?(
    chatId: string,
    options?: GroupParticipantSnapshotOptions
  ): Promise<GroupParticipantSnapshot>;
  getGroupMembershipRequests?(chatId: string): Promise<GroupMembershipRequest[]>;
  joinGroupByInvite?(inviteLink: string): Promise<{chatId: string; status: 'joined' | 'requested'}>;
  getGroupCapabilities(chatId: string, options?: GroupControlReadOptions): Promise<GroupCapabilities>;
  canSendGroupHistoryBundle(chatId: string): Promise<boolean>;
  getKnownChats?(): Promise<KnownChat[]>;
  addParticipant(chatId: string, participantWid: string): Promise<AddParticipantResult>;
  claimRequiredGroupCreatorAdd(
    chatId: string,
    creatorEvidence: GroupParticipantIdentityEvidence,
    idempotencyKey: string,
    mode: RequiredGroupCreatorAddClaimMode
  ): Promise<RequiredGroupCreatorAddClaim>;
  addRequiredGroupCreatorOnce(
    chatId: string,
    creatorIdentityId: string,
    providerWid: string,
    idempotencyKey: string,
    claimToken: string
  ): Promise<RequiredGroupCreatorAddResult>;
  addParticipantsWithHistory(chatId: string, participantWids: string[], options: AddParticipantsWithHistoryOptions): Promise<AddParticipantsWithHistoryResult>;
  removeParticipant(chatId: string, participantWid: string): Promise<void>;
  promoteParticipant(chatId: string, participantWid: string): Promise<void>;
  demoteParticipant(chatId: string, participantWid: string): Promise<void>;
  setGroupMemberTag(chatId: string, tag: string): Promise<void>;
  approveMembershipRequest(chatId: string, participantWid: string): Promise<void>;
  rejectMembershipRequest(chatId: string, participantWid: string): Promise<void>;
  setGroupMessagesAdminsOnly(chatId: string, enabled: boolean): Promise<void>;
  setGroupInfoAdminsOnly(chatId: string, enabled: boolean): Promise<void>;
  setGroupAddMembersAdminsOnly(chatId: string, enabled: boolean): Promise<void>;
  setGroupInviteLinkAdminsOnly(chatId: string, enabled: boolean): Promise<void>;
  setGroupMembershipApprovalMode(chatId: string, enabled: boolean): Promise<void>;
  setGroupDisappearingMessages(chatId: string, durationSeconds: number): Promise<void>;
  reconcileGroupSettings(
    chatId: string,
    settings: GroupSettingsPatch
  ): Promise<GroupSettingsReconciliationResult>;
  setGroupReportToAdminMode(chatId: string, enabled: boolean): Promise<void>;
  setGroupHistoryShareMode(chatId: string, mode: GroupHistoryShareMode): Promise<void>;
  setCommunityMemberAddEveryoneAllowed(chatId: string, enabled: boolean): Promise<void>;
  setCommunityGroupCreateEveryoneAllowed(chatId: string, enabled: boolean): Promise<void>;
  setGroupSubject(chatId: string, subject: string): Promise<void>;
  setGroupDescription(chatId: string, description: string, expectedDescriptionSha256?: string): Promise<void>;
  setGroupPicture(chatId: string, file: TransportFile): Promise<void>;
  deleteGroupPicture(chatId: string): Promise<void>;
  getGroupInviteCode(chatId: string): Promise<string | null>;
  revokeGroupInvite(chatId: string): Promise<string | null>;
  probeCommunitySubgroupLink(
    childGroupJid: string,
    parentCommunityJid: string,
    expectedParticipantEvidence?: readonly GroupParticipantIdentityEvidence[]
  ): Promise<CommunitySubgroupLinkProbe>;
  rearmNeverAttemptedCommunitySubgroupLink(
    childGroupJid: string,
    parentCommunityJid: string
  ): Promise<CommunitySubgroupLinkRearmResult>;
  clearCommunityPendingInviteV4Participants(
    childGroupJid: string,
    participantEvidence: readonly GroupParticipantIdentityEvidence[]
  ): Promise<CommunityPendingInviteV4ClearResult>;
  linkCommunityGroup(
    childGroupJid: string,
    parentCommunityJid: string,
    expectedParticipantEvidence?: readonly GroupParticipantIdentityEvidence[],
    /** Exact provider targets from prior invite-v4 outcomes, bound to IAS identity evidence. */
    pendingInviteV4ProviderEvidence?: readonly PendingInviteV4ProviderEvidence[],
    options?: CommunitySubgroupLinkOptions
  ): Promise<void>;
  unlinkCommunityGroup(childGroupJid: string, parentCommunityJid: string): Promise<void>;
  leaveGroup(chatId: string): Promise<void>;
  deleteChat(chatId: string): Promise<boolean>;
  sendScheduledEvent(chatId: string, event: ScheduledEventInput): Promise<OutboundSendResult | null>;
}

/** One WhatsApp app state collection as the transport sees it (core API 0.3.21). */
export interface TransportAppStateStatus {
  collection: string;
  version: number;
  hasHash: boolean;
  /** When the transport last asked the primary phone for its copy of the collection. */
  recoveryRequestedAt?: string | undefined;
  recoveryRequestId?: string | undefined;
  /** When the phone's copy last replaced the local collection. */
  recoveryCompletedAt?: string | undefined;
  recoveryVersion?: number | undefined;
  recoveryError?: string | undefined;
}

/** A pending request to join a group (Core API 0.3.43 adds how it was made). */
export interface GroupMembershipRequest {
  wid: string;
  requestedAt: string;
  /** For example `invite_link`, `non_admin_add` or `linked_group_join`, when WhatsApp says. */
  requestMethod?: string | undefined;
  /** Names of the attributes WhatsApp sent on the request (diagnostics). */
  attributeKeys?: string[] | undefined;
}
