// Community link, subgroup candidate and suggestion operations on a WhatsApp protocol session.
// Shared by the providers so each runs the same verified logic.
import type { AppConfig } from '../../config/runtimeConfig';
import type { IdentityAddressService } from '../../identity/identityAddressService';
import {
  groupParticipantIdentityEvidenceSchema,
  type GroupParticipantIdentityEvidence
} from '../../identity/groupParticipantIdentityEvidence';
import { logger } from '../../logging/logger';
import { normalizePairingPhoneNumber } from '../clientFactory';
import { extractMessageLinks, inferChatContext } from '../whatsappWebNormalizer';
import { serializeWhatsAppMessageKey } from '../messageIds';
import { acceptedPairingCode } from '../pairingCode';
import { downloadProfilePictureUrl } from '../profilePicture';
import { qrCodeMatrix } from '../qrCodeMatrix';
import { preparePollContent } from '../pollContract';
import { assertStickerSendable, whatsappOutboundMimeType } from '../mediaMimeType';
import {
  TransportCommunityLinkError,
  TransportCommunityLinkPreconditionError,
  TransportCommunitySubgroupPreCreateError,
  TransportCommunitySubgroupCandidateCreationError,
  TransportProviderUnavailableError,
  TransportRateLimitError,
  findTransportRateLimitError,
  normalizeStructuredTransportRateLimitError,
  type TransportCommunityLinkMutationDisposition,
  type TransportCommunityLinkVerificationEvidence,
  type TransportRateLimitOutcome
} from '../transportErrors';
import type {
  CommunityGroupSuggestion,
  CommunityGroupSuggestionRejectionResult,
  CommunityPendingInviteV4ClearResult,
  CommunitySubgroupLinkOptions,
  CommunitySubgroupLinkRearmResult,
  CommunitySuggestionOperation,
  CreatedCommunitySubgroupCandidate,
  CreatedGroup,
  PendingInviteV4ProviderEvidence
} from '../transportTypes';
import { observeCreatedGroupParticipantRateLimit, observeTransportRateLimit } from '../transportRateLimitObservation';
import {
  assertCommunityLinkReadiness,
  assertCommunitySubgroupCandidateParentReadiness,
  clearPendingInviteV4ForParticipants,
  clearPendingInviteV4ForTargets,
  fetchCommunityLinkedGroupJids,
  isCommunityLinkPreconditionError,
  isCommunityMutationRowError,
  isPendingInviteV4ClearRowError,
  mutateCommunityGroup,
  probeCommunityLinkReadiness,
  type CommunityLinkReady,
  type CommunityMutationOperation
} from './communityLinks';
import {
  listCommunityGroupSuggestions,
  mutateCommunitySuggestion,
  rejectCommunityGroupSuggestion
} from './communitySuggestions';
import {
  buildCommunityCandidateCreateIq,
  CommunityCandidateCreatedResponseError,
  parseCommunityCandidateCreateResponse,
  type CommunityCandidateCreatedEnvelope,
  type CommunityCandidateCreateResult
} from './communityCandidateCreate';
import { generateMessageIdV2 } from './protocolNode';
import { protocolIqErrorCode, type ProtocolGroupMetadata, type ProtocolSocket } from './protocolSocket';

const COMMUNITY_MUTATION_MAX_EPOCHS = 1;
const COMMUNITY_VERIFY_ONLY_MAX_OBSERVATIONS = 3;
const COMMUNITY_STABLE_NEGATIVE_OBSERVATIONS = 2;


type CommunityMutationLedgerState =
  | 'pending'
  | 'verify_only'
  | 'mutation_allowed'
  | 'operator_required';
type CommunityMutationOutcome =
  | 'not_attempted'
  | 'pending'
  | 'acknowledged'
  | 'rejected'
  | 'rate_overlimit'
  | 'outcome_unknown';
type CommunityLinkObservationState =
  | 'linked'
  | 'unlinked'
  | 'conflict'
  | 'unreadable';

interface CommunityMutationLedgerEntry {
  operation: CommunityMutationOperation;
  childGroupJid: string;
  parentCommunityJid: string;
  state: CommunityMutationLedgerState;
  mutationEpoch: number;
  observationCount: number;
  negativeObservationCount: number;
  lastMutationOutcome: CommunityMutationOutcome;
  /** Atomic subgroup origin: this relationship is permanently readback-only until an explicit unlink. */
  readbackOnly?: true | undefined;
  hidden?: true | undefined;
  recordedAt: string;
}

interface CommunityLinkObservation {
  state: CommunityLinkObservationState;
  evidence: TransportCommunityLinkVerificationEvidence;
}

export interface CommunityMutationLedgerFile {
  version: 1;
  entries: CommunityMutationLedgerEntry[];
}

type ParticipantIdentityAuthority = Pick<
  IdentityAddressService,
  | 'resolveStableIdentity'
  | 'resolveGroupParticipantEvidenceByIdentityId'
  | 'correlateGroupParticipantEvidence'
>;

/** Where the community mutation ledger is kept durably. */
export interface CommunityMutationLedgerStore {
  /** The stored ledger document, or undefined when none was ever written. */
  load(): Promise<unknown>;
  /**
   * Replaces the stored document. `beforeCommit` runs right before the durable commit and may
   * throw to abandon the write; once the commit happened, save must not fail.
   */
  save(document: CommunityMutationLedgerFile, beforeCommit: () => void): Promise<void>;
}

/** What a provider supplies to run community operations on its WhatsApp session. */
export interface CommunityOperationsHost {
  readonly providerId: 'baileys' | 'whatsmeow';
  /** Increases whenever the provider's session lifecycle restarts. */
  lifecycleGeneration(): number;
  isRunning(): boolean;
  requireReadySocket(): Promise<ProtocolSocket>;
  /** The socket is still the provider's current, ready session. */
  isCurrentSocket(socket: ProtocolSocket): boolean;
  identityAuthority(): ParticipantIdentityAuthority;
  rememberGroups(groups: readonly ProtocolGroupMetadata[]): void;
  runNativeGroupMutation<T>(operation: () => Promise<T>): Promise<T>;
  readTrustedContactPrivacyToken(
    socket: ProtocolSocket,
    evidence: GroupParticipantIdentityEvidence
  ): Promise<Uint8Array | undefined>;
  readonly ledgerStore: CommunityMutationLedgerStore;
}


export class CommunityOperations {
  private communityMutationTail: Promise<void> = Promise.resolve();
  private communityMutationLedger: Map<string, CommunityMutationLedgerEntry> | undefined;

  constructor(private readonly host: CommunityOperationsHost) {}

  /** Community mutations still queued or running; a lifecycle stop waits for them. */
  pendingMutations(): Promise<void> {
    return this.communityMutationTail;
  }

  /** Forget the cached ledger, so the next mutation reloads it from the store. */
  forgetLedgerCache(): void {
    this.communityMutationLedger = undefined;
  }

  /** Runs `step` after the queued community mutations and before later ones; the ledger is reloaded afterwards. */
  runLedgerStep<T>(step: () => Promise<T>): Promise<T> {
    return this.serializeCommunityMutation(async () => {
      try {
        return await step();
      } finally {
        this.communityMutationLedger = undefined;
      }
    });
  }

  /**
   * The account's pairing ends or begins afresh: store an empty ledger and forget the cache. The
   * ledger belongs to the pairing (Baileys kept it inside its auth folder, which an unpair or a new
   * pairing removed). Call it only once queued and running mutations have settled.
   */
  async resetLedger(): Promise<void> {
    try {
      await this.host.ledgerStore.save({ version: 1, entries: [] }, () => undefined);
    } finally {
      this.communityMutationLedger = undefined;
    }
  }

  async operateCommunitySuggestions(communityJid: string, hintGroupJid: string, operation: CommunitySuggestionOperation): Promise<unknown> {
    return this.serializeCommunityMutation(async () => {
      const socket = await this.host.requireReadySocket();
      return this.host.runNativeGroupMutation(() => mutateCommunitySuggestion(socket, communityJid, hintGroupJid, operation));
    });
  }

  async listCommunityGroupSuggestions(
    communityJid: string,
    joinedSubgroupHintJid: string
  ): Promise<CommunityGroupSuggestion[]> {
    const socket = await this.host.requireReadySocket();
    return listCommunityGroupSuggestions(socket, communityJid, joinedSubgroupHintJid);
  }

  async rejectCommunityGroupSuggestion(
    suggestion: CommunityGroupSuggestion,
    joinedSubgroupHintJid: string
  ): Promise<CommunityGroupSuggestionRejectionResult> {
    const socket = await this.host.requireReadySocket();
    return rejectCommunityGroupSuggestion(socket, suggestion, joinedSubgroupHintJid);
  }

  async createCommunitySubgroupCandidate(
    title: string,
    parentCommunityJid: string,
    creatorEvidenceInput: GroupParticipantIdentityEvidence,
    membershipApprovalMode = false,
    options: { hidden?: boolean | undefined } = {}
  ): Promise<CreatedCommunitySubgroupCandidate> {
    const operationGeneration = this.host.lifecycleGeneration();
    return this.serializeCommunityMutation(async () => {
      let parentJid: string;
      let creatorEvidence: GroupParticipantIdentityEvidence;
      try {
        parentJid = requireGroupJid(parentCommunityJid);
        creatorEvidence = groupParticipantIdentityEvidenceSchema.parse(creatorEvidenceInput);
        requirePhoneNumberParticipantJid(creatorEvidence.providerTargets.baileys);
      } catch (error) {
        throw communitySubgroupPreCreateError(this.host.providerId, {
          title,
          participantCount: 1,
          parentCommunityJid,
          phase: 'validate_request',
          certainty: 'not_created',
          error
        });
      }
      let socket: ProtocolSocket;
      try {
        this.assertCommunityMutationGeneration(operationGeneration);
        socket = await this.host.requireReadySocket();
        this.assertCommunityMutationGeneration(operationGeneration);
      } catch (error) {
        throw communitySubgroupPreCreateError(this.host.providerId, {
          title,
          participantCount: 1,
          parentCommunityJid: parentJid,
          phase: 'require_provider',
          certainty: 'not_created',
          error
        });
      }
      try {
        const parentReadiness = await assertCommunitySubgroupCandidateParentReadiness(
          this.host.identityAuthority(),
          socket,
          parentJid
        );
        this.assertCommunityMutationGeneration(operationGeneration);
        if (!this.host.isCurrentSocket(socket)) {
          throw this.communityMutationGenerationError(operationGeneration);
        }
        this.host.rememberGroups([parentReadiness.parentMetadata]);
      } catch (error) {
        throw communitySubgroupPreCreateError(this.host.providerId, {
          title,
          participantCount: 1,
          parentCommunityJid: parentJid,
          phase: 'validate_parent',
          certainty: 'not_created',
          error
        });
      }
      let createRequest: ReturnType<typeof buildCommunityCandidateCreateIq>;
      let createRequestId: string;
      try {
        // WhatsApp adds the connected bot implicitly. The one explicit
        // participant is the initiating event/command creator; all remaining
        // attendees are reconciled best-effort after the atomic parent link.
        // This first-class raw boundary preserves the creator's exact
        // participant result and supplies the IAS-authorized trusted-contact
        // token when the session has one; generic communityCreateGroup drops both
        // pieces of evidence.
        this.assertCommunityMutationGeneration(operationGeneration);
        if (!this.host.isCurrentSocket(socket)) {
          throw this.communityMutationGenerationError(operationGeneration);
        }
        const privacyToken = await this.host.readTrustedContactPrivacyToken(socket, creatorEvidence);
        createRequestId = socket.generateMessageTag();
        createRequest = buildCommunityCandidateCreateIq({
          requestId: createRequestId,
          subject: title,
          createKey: generateMessageIdV2(),
          parentCommunityJid: parentJid,
          membershipApprovalMode,
          hidden: options.hidden,
          creatorEvidence,
          ...(privacyToken ? { privacyToken } : {})
        });
      } catch (error) {
        throw communitySubgroupPreCreateError(this.host.providerId, {
          title,
          participantCount: 1,
          parentCommunityJid: parentJid,
          phase: 'group_create',
          certainty: 'not_created',
          error
        });
      }
      try {
        this.assertCommunityMutationGeneration(operationGeneration);
        if (!this.host.isCurrentSocket(socket)) {
          throw this.communityMutationGenerationError(operationGeneration);
        }
      } catch (error) {
        throw communitySubgroupPreCreateError(this.host.providerId, {
          title,
          participantCount: 1,
          parentCommunityJid: parentJid,
          phase: 'group_create',
          certainty: 'not_created',
          error
        });
      }
      let createResponse: unknown;
      try {
        createResponse = await socket.query(createRequest);
      } catch (error) {
        throw communitySubgroupPreCreateError(this.host.providerId, {
          title,
          participantCount: 1,
          parentCommunityJid: parentJid,
          phase: 'group_create',
          certainty: isDefinitiveGroupCreateRejection(error) ? 'not_created' : 'unknown',
          error
        });
      }
      let rawCreated: CommunityCandidateCreateResult;
      try {
        rawCreated = parseCommunityCandidateCreateResponse(
          this.host.identityAuthority(),
          createResponse,
          {
            requestId: createRequestId,
            subject: title,
            creatorEvidence
          }
        );
      } catch (error) {
        if (error instanceof CommunityCandidateCreatedResponseError) {
          const created = withMissingCommunitySubgroupCreator(
            createdCommunityCandidateGroupResultFromEnvelope(error.created, title, creatorEvidence),
            creatorEvidence
          );
          const candidate = communitySubgroupCandidateResult(
            created,
            parentJid,
            creatorEvidence
          );
          try {
            await this.checkpointAtomicCommunitySubgroupLink(
              candidate.chatId,
              parentJid,
              operationGeneration
            );
          } catch (checkpointError) {
            throw new TransportCommunitySubgroupCandidateCreationError(
              this.host.providerId,
              platformWid(parentJid),
              candidate,
              checkpointError,
              {
                mutationDisposition: 'not_attempted',
                recoveryDisposition: 'operator_required'
              }
            );
          }
          throw new TransportCommunitySubgroupCandidateCreationError(
            this.host.providerId,
            platformWid(parentJid),
            candidate,
            new TransportCommunityLinkPreconditionError(
              candidate.chatId,
              platformWid(parentJid),
              'creator_membership_unreadable',
              'WhatsApp created the community subgroup, but the initiating-creator result could not be validated; fresh membership recovery is required.',
              { cause: error }
            ),
            { mutationDisposition: 'not_attempted' }
          );
        }
        throw communitySubgroupPreCreateError(this.host.providerId, {
          title,
          participantCount: 1,
          parentCommunityJid: parentJid,
          phase: 'group_create',
          certainty: 'unknown',
          error
        });
      }
      let created = createdCommunityCandidateGroupResult(rawCreated, title);
      const candidate = communitySubgroupCandidateResult(created, parentJid, creatorEvidence);
      try {
        await this.checkpointAtomicCommunitySubgroupLink(
          candidate.chatId,
          parentJid,
          operationGeneration
        );
      } catch (error) {
        created = withPendingCommunitySubgroupCreatorVerification(created, creatorEvidence);
        throw new TransportCommunitySubgroupCandidateCreationError(
          this.host.providerId,
          platformWid(parentJid),
          communitySubgroupCandidateResult(created, parentJid, creatorEvidence),
          error,
          {
            mutationDisposition: 'not_attempted',
            recoveryDisposition: 'operator_required'
          }
        );
      }
      if (rawCreated.creatorOutcome.errorCode === 429) {
        // Creation itself is complete and durably checkpointed. Preserve the
        // candidate, defer all provider readback until after cooldown, and let
        // verify-only recovery establish creator membership later.
        created = withPendingCommunitySubgroupCreatorVerification(created, creatorEvidence);
        return observeCreatedGroupParticipantRateLimit(
          communitySubgroupCandidateResult(created, parentJid, creatorEvidence),
          this.host.providerId,
          'createCommunitySubgroupCandidate'
        );
      }
      if (
        operationGeneration !== this.host.lifecycleGeneration() ||
        !this.host.isCurrentSocket(socket)
      ) {
        created = withPendingCommunitySubgroupCreatorVerification(created, creatorEvidence);
        throw new TransportCommunitySubgroupCandidateCreationError(
          this.host.providerId,
          platformWid(parentJid),
          communitySubgroupCandidateResult(created, parentJid, creatorEvidence),
          this.communityMutationGenerationError(operationGeneration),
          {
            mutationDisposition: 'not_attempted',
            recoveryDisposition: 'verify_only'
          }
        );
      }
      try {
        const readiness = await assertCommunityLinkReadiness(
          this.host.identityAuthority(),
          socket,
          created.chatId,
          parentJid,
          [creatorEvidence]
        );
        this.assertCommunityMutationGeneration(operationGeneration);
        if (!this.host.isCurrentSocket(socket)) {
          throw this.communityMutationGenerationError(operationGeneration);
        }
        await this.assertAtomicCommunitySubgroupParent(
          socket,
          readiness.childMetadata,
          created.chatId,
          parentJid,
          operationGeneration
        );
        created = withConfirmedCommunitySubgroupCreator(created, creatorEvidence);
        this.host.rememberGroups([readiness.childMetadata, readiness.parentMetadata]);
      } catch (error) {
        if (
          isCommunityLinkPreconditionError(error)
          && error.probe.missingExpectedParticipantIdentityIds.includes(creatorEvidence.identityId)
          && error.probe.blockers.every((blocker) => blocker.code === 'required_participant_missing')
          && error.probe.childMetadata
          && error.probe.parentMetadata
        ) {
          try {
            await this.assertAtomicCommunitySubgroupParent(
              socket,
              error.probe.childMetadata,
              created.chatId,
              parentJid,
              operationGeneration
            );
            created = withMissingCommunitySubgroupCreator(created, creatorEvidence);
            this.host.rememberGroups([error.probe.childMetadata, error.probe.parentMetadata]);
            return observeCreatedGroupParticipantRateLimit(
              communitySubgroupCandidateResult(created, parentJid, creatorEvidence),
              this.host.providerId,
              'createCommunitySubgroupCandidate'
            );
          } catch (parentError) {
            created = withPendingCommunitySubgroupCreatorVerification(created, creatorEvidence);
            throw new TransportCommunitySubgroupCandidateCreationError(
              this.host.providerId,
              platformWid(parentJid),
              communitySubgroupCandidateResult(created, parentJid, creatorEvidence),
              parentError,
              { mutationDisposition: 'not_attempted' }
            );
          }
        }
        created = withPendingCommunitySubgroupCreatorVerification(created, creatorEvidence);
        throw new TransportCommunitySubgroupCandidateCreationError(
          this.host.providerId,
          platformWid(parentJid),
          communitySubgroupCandidateResult(created, parentJid, creatorEvidence),
          error,
          { mutationDisposition: 'not_attempted' }
        );
      }
      return observeCreatedGroupParticipantRateLimit(
        communitySubgroupCandidateResult(created, parentJid, creatorEvidence),
        this.host.providerId,
        'createCommunitySubgroupCandidate'
      );
    });
  }

  async probeCommunitySubgroupLink(
    childGroupJid: string,
    parentCommunityJid: string,
    expectedParticipantEvidence: readonly GroupParticipantIdentityEvidence[] = []
  ) {
    const childJid = requireGroupJid(childGroupJid);
    const parentJid = requireGroupJid(parentCommunityJid);
    const socket = await this.host.requireReadySocket();
    const probe = await probeCommunityLinkReadiness(
      this.host.identityAuthority(),
      socket,
      childJid,
      parentJid,
      expectedParticipantEvidence
    );
    const { childMetadata: _childMetadata, parentMetadata: _parentMetadata, ...publicProbe } = probe;
    return publicProbe;
  }

  async rearmNeverAttemptedCommunitySubgroupLink(
    childGroupJid: string,
    parentCommunityJid: string
  ): Promise<CommunitySubgroupLinkRearmResult> {
    const childJid = requireGroupJid(childGroupJid);
    const parentJid = requireGroupJid(parentCommunityJid);
    const operationGeneration = this.host.lifecycleGeneration();
    return this.serializeCommunityMutation(async () => this.rearmNeverAttemptedCommunityLink(
      childJid,
      parentJid,
      operationGeneration
    ));
  }

  async clearCommunityPendingInviteV4Participants(
    childGroupJid: string,
    participantEvidence: readonly GroupParticipantIdentityEvidence[]
  ): Promise<CommunityPendingInviteV4ClearResult> {
    const childJid = requireGroupJid(childGroupJid);
    const operationGeneration = this.host.lifecycleGeneration();
    return this.serializeCommunityMutation(async () => {
      const socket = await this.host.requireReadySocket();
      this.assertCommunityMutationGeneration(operationGeneration);
      const cleared = await clearPendingInviteV4ForParticipants(
        this.host.identityAuthority(),
        socket,
        childJid,
        participantEvidence
      );
      this.assertCommunityMutationGeneration(operationGeneration);
      if (!this.host.isCurrentSocket(socket)) {
        throw this.communityMutationGenerationError(operationGeneration);
      }
      return {
        childGroupJid: platformWid(cleared.childGroupJid),
        participants: cleared.participants.map((participant) => ({
          identityId: participant.identityId,
          requestedWid: platformWid(participant.requestedJid),
          observed: participant.observed,
          status: participant.status
        }))
      };
    });
  }

  async linkCommunityGroup(
    childGroupJid: string,
    parentCommunityJid: string,
    expectedParticipantEvidence: readonly GroupParticipantIdentityEvidence[] = [],
    pendingInviteV4ProviderEvidence: readonly PendingInviteV4ProviderEvidence[] = [],
    options: CommunitySubgroupLinkOptions = {}
  ): Promise<void> {
    const childJid = requireGroupJid(childGroupJid);
    const parentJid = requireGroupJid(parentCommunityJid);
    const operationGeneration = this.host.lifecycleGeneration();
    await this.serializeCommunityMutation(async () => {
      await this.performVerifiedCommunityLinkMutation(
        'link',
        childJid,
        parentJid,
        operationGeneration,
        expectedParticipantEvidence,
        pendingInviteV4ProviderEvidence,
        options.mutationPolicy ?? 'allow',
        options.hidden === true
      );
    });
  }

  async unlinkCommunityGroup(childGroupJid: string, parentCommunityJid: string): Promise<void> {
    const operationGeneration = this.host.lifecycleGeneration();
    await this.serializeCommunityMutation(async () => {
      await this.performVerifiedCommunityLinkMutation(
        'unlink',
        childGroupJid,
        parentCommunityJid,
        operationGeneration
      );
    });
  }

  private serializeCommunityMutation<T>(operation: () => Promise<T>): Promise<T> {
    const current = this.communityMutationTail.then(operation, operation);
    this.communityMutationTail = current.then(
      () => undefined,
      () => undefined
    );
    return current;
  }

  /**
   * The subgroup create IQ already carried linked_parent. Burn the one explicit
   * link-mutation epoch before exposing the child to callers so every later
   * completion/recovery call can only verify that atomic relationship.
   */
  private async checkpointAtomicCommunitySubgroupLink(
    childGroupJid: string,
    parentCommunityJid: string,
    operationGeneration: number
  ): Promise<void> {
    const childJid = requireGroupJid(childGroupJid);
    const parentJid = requireGroupJid(parentCommunityJid);
    await this.putCommunityMutationLedgerEntry(
      communityMutationLedgerKey(childJid, parentJid),
      {
        operation: 'link',
        childGroupJid: childJid,
        parentCommunityJid: parentJid,
        state: 'verify_only',
        mutationEpoch: COMMUNITY_MUTATION_MAX_EPOCHS,
        observationCount: 0,
        negativeObservationCount: 0,
        // No standalone <links> mutation was attempted. The atomic create
        // consumes that mutation budget by carrying linked_parent itself.
        lastMutationOutcome: 'not_attempted',
        readbackOnly: true,
        recordedAt: new Date().toISOString()
      },
      operationGeneration
    );
  }

  private async assertAtomicCommunitySubgroupParent(
    socket: ProtocolSocket,
    childMetadata: ProtocolGroupMetadata,
    childGroupJid: string,
    parentCommunityJid: string,
    operationGeneration: number
  ): Promise<void> {
    const childJid = requireGroupJid(childGroupJid);
    const parentJid = requireGroupJid(parentCommunityJid);
    const observedParent = platformWid(childMetadata.linkedParent) || null;
    let parentListsChild: boolean | null = null;
    let parentLinkedGroupsError: string | undefined;
    try {
      const linkedGroups = await fetchCommunityLinkedGroupJids(socket, parentJid);
      parentListsChild = linkedGroups.linkedGroupJids.some(
        (groupJid) => platformWid(groupJid) === platformWid(childJid)
      );
    } catch (error) {
      parentLinkedGroupsError = errorMessage(error);
    }
    this.assertCommunityMutationGeneration(operationGeneration);
    if (!this.host.isCurrentSocket(socket)) {
      throw this.communityMutationGenerationError(operationGeneration);
    }
    if (
      observedParent === platformWid(parentJid) ||
      parentListsChild === true
    ) {
      logger.info({
        childGroupJid: childJid,
        parentCommunityJid: parentJid,
        childLinkedParent: observedParent,
        parentListsChild
      }, 'Atomic community subgroup creation verified');
      return;
    }
    const conflictingParent = Boolean(observedParent && observedParent !== platformWid(parentJid));
    throw new TransportCommunityLinkError(
      'link',
      this.host.providerId,
      platformWid(childJid),
      platformWid(parentJid),
      'not_attempted',
      [{
        attempt: 1,
        childParentCommunityJid: observedParent,
        parentListsChild,
        ...(parentLinkedGroupsError ? { parentLinkedGroupsError } : {})
      }],
      new Error(conflictingParent
        ? `Atomic community subgroup create returned conflicting parent ${observedParent}.`
        : 'WhatsApp acknowledged atomic community subgroup creation, but the parent relationship is not readable yet.'),
      conflictingParent ? 'operator_required' : 'verify_only'
    );
  }

  private assertCommunityMutationGeneration(operationGeneration: number): void {
    if (!this.host.isRunning() || operationGeneration !== this.host.lifecycleGeneration()) {
      throw this.communityMutationGenerationError(operationGeneration);
    }
  }

  private communityMutationGenerationError(operationGeneration: number): TransportProviderUnavailableError {
    return new TransportProviderUnavailableError(
      this.host.providerId,
      `WhatsApp session lifecycle changed during community mutation ` +
      `(started ${operationGeneration}, current ${this.host.lifecycleGeneration()}).`
    );
  }

  private async rearmNeverAttemptedCommunityLink(
    childGroupJid: string,
    parentCommunityJid: string,
    operationGeneration: number
  ): Promise<CommunitySubgroupLinkRearmResult> {
    this.assertCommunityMutationGeneration(operationGeneration);
    const ledgerKey = communityMutationLedgerKey(childGroupJid, parentCommunityJid);
    const entry = await this.communityMutationLedgerEntry(ledgerKey, operationGeneration);
    if (!entry) {
      throw new Error(
        `No durable community-link reconciliation exists for ${childGroupJid} ` +
        `under ${parentCommunityJid}.`
      );
    }
    if (
      entry.operation !== 'link' ||
      entry.state !== 'operator_required' ||
      entry.mutationEpoch !== 0 ||
      entry.lastMutationOutcome !== 'not_attempted'
    ) {
      throw this.communityMutationReconciliationError(
        entry,
        {
          state: 'unreadable',
          evidence: {
            attempt: 1,
            childParentCommunityJid: null,
            parentListsChild: null
          }
        },
        'operator_required',
        'This durable community mutation is not an exact never-attempted epoch-zero link halt.'
      );
    }

    const socket = await this.host.requireReadySocket();
    this.assertCommunityMutationGeneration(operationGeneration);
    if (!this.host.isCurrentSocket(socket)) {
      throw this.communityMutationGenerationError(operationGeneration);
    }
    let readiness: CommunityLinkReady;
    try {
      readiness = await assertCommunityLinkReadiness(
        this.host.identityAuthority(),
        socket,
        childGroupJid,
        parentCommunityJid
      );
    } catch (error) {
      if (!isCommunityLinkPreconditionError(error)) {
        throw error;
      }
      const observedParent = platformWid(error.probe.child.linkedParent);
      throw this.communityMutationReconciliationError(
        entry,
        {
          state: observedParent && observedParent !== platformWid(parentCommunityJid)
            ? 'conflict'
            : 'unreadable',
          evidence: {
            attempt: 1,
            childParentCommunityJid: observedParent || null,
            parentListsChild: null,
            childMetadataError: error.message
          }
        },
        'operator_required',
        'Fresh readiness did not permit explicit link rearming.',
        'not_attempted',
        error
      );
    }
    this.assertCommunityMutationGeneration(operationGeneration);
    if (!this.host.isCurrentSocket(socket)) {
      throw this.communityMutationGenerationError(operationGeneration);
    }
    this.host.rememberGroups([readiness.childMetadata, readiness.parentMetadata]);
    const linkedGroups = await fetchCommunityLinkedGroupJids(socket, parentCommunityJid);
    this.assertCommunityMutationGeneration(operationGeneration);
    if (!this.host.isCurrentSocket(socket)) {
      throw this.communityMutationGenerationError(operationGeneration);
    }

    const observedParent = platformWid(readiness.childMetadata.linkedParent);
    const parentListsChild = linkedGroups.linkedGroupJids.some(
      (groupJid) => platformWid(groupJid) === platformWid(childGroupJid)
    );
    if (observedParent || parentListsChild) {
      const observation: CommunityLinkObservation = {
        state: observedParent && observedParent !== platformWid(parentCommunityJid)
          ? 'conflict'
          : parentListsChild
            ? 'linked'
            : 'unreadable',
        evidence: {
          attempt: 1,
          childParentCommunityJid: observedParent || null,
          parentListsChild
        }
      };
      throw this.communityMutationReconciliationError(
        entry,
        observation,
        'operator_required',
        'The exact child and parent do not have strict authoritative unlinked state.'
      );
    }

    const mutationAllowed = {
      ...entry,
      state: 'mutation_allowed',
      negativeObservationCount: Math.min(
        entry.negativeObservationCount + 1,
        COMMUNITY_STABLE_NEGATIVE_OBSERVATIONS
      ),
      recordedAt: new Date().toISOString()
    } satisfies CommunityMutationLedgerEntry;
    await this.putCommunityMutationLedgerEntry(
      ledgerKey,
      mutationAllowed,
      operationGeneration
    );
    return {
      childGroupJid: platformWid(childGroupJid),
      parentCommunityJid: platformWid(parentCommunityJid),
      recoveryDisposition: 'mutation_allowed',
      mutationDisposition: 'not_attempted',
      evidence: {
        attempt: 1,
        childParentCommunityJid: null,
        parentListsChild: false
      }
    };
  }

  private async performVerifiedCommunityLinkMutation(
    operation: CommunityMutationOperation,
    childGroupJid: string,
    parentCommunityJid: string,
    operationGeneration: number,
    expectedParticipantEvidence: readonly GroupParticipantIdentityEvidence[] = [],
    pendingInviteV4ProviderEvidence: readonly PendingInviteV4ProviderEvidence[] = [],
    mutationPolicy: NonNullable<CommunitySubgroupLinkOptions['mutationPolicy']> = 'allow',
    hidden = false
  ): Promise<void> {
    const childJid = requireGroupJid(childGroupJid);
    const parentJid = requireGroupJid(parentCommunityJid);
    const participantEvidence = expectedParticipantEvidence.map((value) =>
      groupParticipantIdentityEvidenceSchema.parse(value));
    this.assertCommunityMutationGeneration(operationGeneration);
    const ledgerKey = communityMutationLedgerKey(childJid, parentJid);
    let persistedMutation = await this.communityMutationLedgerEntry(
      ledgerKey,
      operationGeneration
    );
    if (persistedMutation && persistedMutation.operation !== operation) {
      const observation = await this.observeCommunityLink(
        childJid,
        parentJid,
        operationGeneration
      );
      if (communityLinkObservationMatches(observation.state, operation)) {
        if (operation === 'link' && mutationPolicy === 'verify_only') {
          await this.checkpointAtomicCommunitySubgroupLink(
            childJid,
            parentJid,
            operationGeneration
          );
        } else {
          await this.deleteCommunityMutationLedgerEntry(ledgerKey, operationGeneration);
        }
        return;
      }
      if (communityLinkObservationMatches(observation.state, persistedMutation.operation)) {
        await this.deleteCommunityMutationLedgerEntry(ledgerKey, operationGeneration);
        persistedMutation = undefined;
      } else {
        const operatorRequired = {
          ...persistedMutation,
          state: 'operator_required',
          observationCount: Math.min(
            persistedMutation.observationCount + 1,
            COMMUNITY_VERIFY_ONLY_MAX_OBSERVATIONS
          ),
          negativeObservationCount: 0,
          recordedAt: new Date().toISOString()
        } satisfies CommunityMutationLedgerEntry;
        await this.putCommunityMutationLedgerEntry(
          ledgerKey,
          operatorRequired,
          operationGeneration
        );
        throw this.communityMutationReconciliationError(
          operatorRequired,
          observation,
          'operator_required',
          `A requested ${operation} cannot supersede an unresolved durable ` +
          `${persistedMutation.operation} mutation.`
        );
      }
    }

    if (operation === 'link' && mutationPolicy === 'verify_only') {
      const upgradingReadbackOnly = persistedMutation?.readbackOnly !== true;
      const readbackOnlyEntry = persistedMutation?.operation === 'link'
        ? {
            ...persistedMutation,
            state: persistedMutation.state === 'operator_required'
              ? 'operator_required' as const
              : 'verify_only' as const,
            mutationEpoch: COMMUNITY_MUTATION_MAX_EPOCHS,
            observationCount: upgradingReadbackOnly ? 0 : persistedMutation.observationCount,
            negativeObservationCount: upgradingReadbackOnly
              ? 0
              : persistedMutation.negativeObservationCount,
            readbackOnly: true as const,
            recordedAt: new Date().toISOString()
          }
        : {
            operation: 'link' as const,
            childGroupJid: childJid,
            parentCommunityJid: parentJid,
            state: 'verify_only' as const,
            mutationEpoch: COMMUNITY_MUTATION_MAX_EPOCHS,
            observationCount: 0,
            negativeObservationCount: 0,
            lastMutationOutcome: 'not_attempted' as const,
            readbackOnly: true as const,
            recordedAt: new Date().toISOString()
          };
      if (
        !persistedMutation ||
        persistedMutation.readbackOnly !== true ||
        persistedMutation.mutationEpoch !== COMMUNITY_MUTATION_MAX_EPOCHS ||
        persistedMutation.state === 'pending' ||
        persistedMutation.state === 'mutation_allowed'
      ) {
        await this.putCommunityMutationLedgerEntry(
          ledgerKey,
          readbackOnlyEntry,
          operationGeneration
        );
      }
      const readbackResolved = await this.reconcilePersistedCommunityMutation(
        ledgerKey,
        readbackOnlyEntry,
        operationGeneration,
        participantEvidence,
        pendingInviteV4ProviderEvidence
      );
      if (readbackResolved) {
        return;
      }
      throw new TransportProviderUnavailableError(
        this.host.providerId,
        `Verify-only community-link reconciliation for ${childJid} returned without a result.`
      );
    }

    if (persistedMutation?.operation === operation) {
      if (operation === 'link' && Boolean(persistedMutation.hidden) !== hidden) {
        throw new Error('Resolve the pending community link with its original visibility before changing the selection.');
      }
      const persistedResolved = await this.reconcilePersistedCommunityMutation(
        ledgerKey,
        persistedMutation,
        operationGeneration,
        participantEvidence,
        pendingInviteV4ProviderEvidence
      );
      if (persistedResolved) {
        return;
      }
    }

    if (operation === 'link') {
      await this.executeCommunityMutationEpoch(ledgerKey, {
        operation,
        ...(hidden ? { hidden: true } : {}),
        childGroupJid: childJid,
        parentCommunityJid: parentJid,
        state: 'pending',
        mutationEpoch: 1,
        observationCount: 0,
        negativeObservationCount: 0,
        lastMutationOutcome: 'pending',
        recordedAt: new Date().toISOString()
      }, operationGeneration, participantEvidence, pendingInviteV4ProviderEvidence);
      return;
    }

    const before = await this.observeCommunityLink(
      childJid,
      parentJid,
      operationGeneration
    );
    if (communityLinkObservationMatches(before.state, operation)) {
      return;
    }
    if (!communityLinkObservationMatches(before.state, oppositeCommunityMutation(operation))) {
      const preflightEntry = {
        operation,
        childGroupJid: childJid,
        parentCommunityJid: parentJid,
        state: before.state === 'conflict' ? 'operator_required' : 'verify_only',
        mutationEpoch: 0,
        observationCount: 1,
        negativeObservationCount: 0,
        lastMutationOutcome: 'not_attempted',
        recordedAt: new Date().toISOString()
      } satisfies CommunityMutationLedgerEntry;
      await this.putCommunityMutationLedgerEntry(
        ledgerKey,
        preflightEntry,
        operationGeneration
      );
      throw new TransportCommunityLinkError(
        operation,
        this.host.providerId,
        platformWid(childJid),
        platformWid(parentJid),
        'not_attempted',
        [before.evidence],
        new Error('Could not establish authoritative pre-mutation child and parent state.'),
        before.state === 'conflict' ? 'operator_required' : 'verify_only'
      );
    }

    await this.executeCommunityMutationEpoch(ledgerKey, {
      operation,
      childGroupJid: childJid,
      parentCommunityJid: parentJid,
      state: 'pending',
      mutationEpoch: 1,
      observationCount: 0,
      negativeObservationCount: 0,
      lastMutationOutcome: 'pending',
      recordedAt: new Date().toISOString()
    }, operationGeneration);
  }

  private async reconcilePersistedCommunityMutation(
    ledgerKey: string,
    entry: CommunityMutationLedgerEntry,
    operationGeneration: number,
    expectedParticipantEvidence: readonly GroupParticipantIdentityEvidence[] = [],
    pendingInviteV4ProviderEvidence: readonly PendingInviteV4ProviderEvidence[] = []
  ): Promise<boolean> {
    const observation = await this.observeCommunityLink(
      entry.childGroupJid,
      entry.parentCommunityJid,
      operationGeneration
    );
    if (communityLinkObservationMatches(observation.state, entry.operation)) {
      if (entry.readbackOnly) {
        await this.putCommunityMutationLedgerEntry(
          ledgerKey,
          {
            ...entry,
            state: 'verify_only',
            mutationEpoch: COMMUNITY_MUTATION_MAX_EPOCHS,
            observationCount: 0,
            negativeObservationCount: 0,
            recordedAt: new Date().toISOString()
          },
          operationGeneration
        );
      } else {
        await this.deleteCommunityMutationLedgerEntry(ledgerKey, operationGeneration);
      }
      return true;
    }
    if (entry.state === 'operator_required') {
      throw this.communityMutationReconciliationError(
        entry,
        observation,
        'operator_required',
        'The durable Community mutation reached its bounded automatic reconciliation limit.'
      );
    }
    if (entry.state === 'mutation_allowed') {
      if (!communityLinkObservationMatches(
        observation.state,
        oppositeCommunityMutation(entry.operation)
      )) {
        const observationCount = entry.observationCount + 1;
        const operatorRequired = observation.state === 'conflict' ||
          observationCount >= COMMUNITY_VERIFY_ONLY_MAX_OBSERVATIONS;
        const nextEntry = {
          ...entry,
          state: operatorRequired ? 'operator_required' : 'verify_only',
          observationCount,
          negativeObservationCount: 0,
          recordedAt: new Date().toISOString()
        } satisfies CommunityMutationLedgerEntry;
        await this.putCommunityMutationLedgerEntry(ledgerKey, nextEntry, operationGeneration);
        throw this.communityMutationReconciliationError(
          nextEntry,
          observation,
          nextEntry.state === 'operator_required' ? 'operator_required' : 'verify_only',
          'WhatsApp state changed before the next bounded community mutation epoch.'
        );
      }
      if (entry.mutationEpoch >= COMMUNITY_MUTATION_MAX_EPOCHS) {
        const operatorRequired = {
          ...entry,
          state: 'operator_required',
          observationCount: entry.observationCount + 1,
          recordedAt: new Date().toISOString()
        } satisfies CommunityMutationLedgerEntry;
        await this.putCommunityMutationLedgerEntry(
          ledgerKey,
          operatorRequired,
          operationGeneration
        );
        throw this.communityMutationReconciliationError(
          operatorRequired,
          observation,
          'operator_required',
          'Community mutation exhausted its bounded mutation epochs.'
        );
      }
      await this.executeCommunityMutationEpoch(ledgerKey, {
        ...entry,
        state: 'pending',
        mutationEpoch: entry.mutationEpoch + 1,
        observationCount: entry.observationCount,
        negativeObservationCount: entry.negativeObservationCount,
        lastMutationOutcome: 'pending',
        recordedAt: new Date().toISOString()
      }, operationGeneration, expectedParticipantEvidence, pendingInviteV4ProviderEvidence);
      return true;
    }

    const observationCount = entry.observationCount + 1;
    const strictNegative = communityLinkObservationMatches(
      observation.state,
      oppositeCommunityMutation(entry.operation)
    );
    const negativeObservationCount = strictNegative
      ? entry.negativeObservationCount + 1
      : 0;
    const conflict = observation.state === 'conflict';
    const stableNegative = negativeObservationCount >= COMMUNITY_STABLE_NEGATIVE_OBSERVATIONS;
    const observationBudgetExhausted = observationCount >= COMMUNITY_VERIFY_ONLY_MAX_OBSERVATIONS;
    const state: CommunityMutationLedgerState = conflict ||
      (stableNegative && entry.mutationEpoch >= COMMUNITY_MUTATION_MAX_EPOCHS) ||
      (!stableNegative && observationBudgetExhausted)
      ? 'operator_required'
      : stableNegative
        ? 'mutation_allowed'
        : 'verify_only';
    const nextEntry = {
      ...entry,
      state,
      observationCount,
      negativeObservationCount,
      recordedAt: new Date().toISOString()
    } satisfies CommunityMutationLedgerEntry;
    await this.putCommunityMutationLedgerEntry(ledgerKey, nextEntry, operationGeneration);
    throw this.communityMutationReconciliationError(
      nextEntry,
      observation,
      state,
      state === 'mutation_allowed'
        ? 'Stable authoritative absence permits one later bounded community mutation epoch.'
        : state === 'operator_required'
          ? 'Community mutation requires explicit operator reconciliation.'
          : 'Community mutation remains in durable readback-only verification.'
    );
  }

  private async executeCommunityMutationEpoch(
    ledgerKey: string,
    pendingEntry: CommunityMutationLedgerEntry,
    operationGeneration: number,
    expectedParticipantEvidence: readonly GroupParticipantIdentityEvidence[] = [],
    pendingInviteV4ProviderEvidence: readonly PendingInviteV4ProviderEvidence[] = []
  ): Promise<void> {
    let mutationSocket: ProtocolSocket;
    let readiness: CommunityLinkReady | undefined;
    let pendingInviteClearStarted = false;
    let pendingInviteClearCompleted = false;
    try {
      this.assertCommunityMutationGeneration(operationGeneration);
      mutationSocket = await this.host.requireReadySocket();
      this.assertCommunityMutationGeneration(operationGeneration);
      if (pendingEntry.operation === 'link') {
        const linkedGroups = await fetchCommunityLinkedGroupJids(
          mutationSocket,
          pendingEntry.parentCommunityJid
        );
        this.assertCommunityMutationGeneration(operationGeneration);
        if (!this.host.isCurrentSocket(mutationSocket)) {
          throw this.communityMutationGenerationError(operationGeneration);
        }
        if (linkedGroups.linkedGroupJids.some(
          (groupJid) => platformWid(groupJid) === platformWid(pendingEntry.childGroupJid)
        )) {
          const childResult = await Promise.allSettled([
            mutationSocket.groupMetadata(pendingEntry.childGroupJid)
          ]).then(([result]) => result!);
          this.assertCommunityMutationGeneration(operationGeneration);
          if (!this.host.isCurrentSocket(mutationSocket)) {
            throw this.communityMutationGenerationError(operationGeneration);
          }
          if (
            childResult.status === 'fulfilled' &&
            platformWid(childResult.value.id) !== platformWid(pendingEntry.childGroupJid)
          ) {
            throw new TransportCommunityLinkError(
              'link',
              this.host.providerId,
              platformWid(pendingEntry.childGroupJid),
              platformWid(pendingEntry.parentCommunityJid),
              'not_attempted',
              [{
                attempt: 1,
                childParentCommunityJid: null,
                parentListsChild: true,
                childMetadataError: `Group metadata identified ${childResult.value.id}.`
              }],
              new Error('WhatsApp returned mismatched child metadata for an existing parent link.'),
              'operator_required'
            );
          }
          const observedParent = childResult.status === 'fulfilled'
            ? platformWid(childResult.value.linkedParent)
            : '';
          if (observedParent && observedParent !== platformWid(pendingEntry.parentCommunityJid)) {
            throw new TransportCommunityLinkError(
              'link',
              this.host.providerId,
              platformWid(pendingEntry.childGroupJid),
              platformWid(pendingEntry.parentCommunityJid),
              'not_attempted',
              [{
                attempt: 1,
                childParentCommunityJid: observedParent,
                parentListsChild: true
              }],
              new Error(`Child metadata names conflicting parent ${observedParent}.`),
              'operator_required'
            );
          }
          await this.deleteCommunityMutationLedgerEntry(ledgerKey, operationGeneration);
          return;
        }
        readiness = await assertCommunityLinkReadiness(
          this.host.identityAuthority(),
          mutationSocket,
          pendingEntry.childGroupJid,
          pendingEntry.parentCommunityJid,
          expectedParticipantEvidence
        );
        this.assertCommunityMutationGeneration(operationGeneration);
        if (!this.host.isCurrentSocket(mutationSocket)) {
          throw this.communityMutationGenerationError(operationGeneration);
        }
        this.host.rememberGroups([readiness.childMetadata, readiness.parentMetadata]);
        if (pendingInviteV4ProviderEvidence.length > 0) {
          pendingInviteClearStarted = true;
          const cleared = await this.host.runNativeGroupMutation(() =>
            clearPendingInviteV4ForTargets(
              this.host.identityAuthority(),
              mutationSocket,
              pendingEntry.childGroupJid,
              pendingInviteV4ProviderEvidence.map((entry) => ({
                participantEvidence: entry.participantEvidence,
                requestedJid: entry.providerWid
              }))
            )
          );
          pendingInviteClearCompleted = true;
          this.assertCommunityMutationGeneration(operationGeneration);
          if (!this.host.isCurrentSocket(mutationSocket)) {
            throw this.communityMutationGenerationError(operationGeneration);
          }
          logger.info({
            childGroupJid: pendingEntry.childGroupJid,
            parentCommunityJid: pendingEntry.parentCommunityJid,
            participants: cleared.participants
          }, 'Cleared expected absent attendee invite-v4 state before community link');
        }
        logger.info({
          childGroupJid: pendingEntry.childGroupJid,
          parentCommunityJid: pendingEntry.parentCommunityJid,
          childParticipantCount: readiness.childMetadata.participants.length,
          parentParticipantCount: readiness.parentMetadata.participants.length,
          childAddressingMode: readiness.childMetadata.addressingMode,
          childJoinApprovalMode: readiness.childMetadata.joinApprovalMode === true,
          childLinkedParent: readiness.childMetadata.linkedParent ?? null,
          pendingInviteV4ServerQueryable: readiness.pendingInviteV4.serverQueryable,
          missingExpectedParticipantIdentityIds: readiness.missingExpectedParticipantIdentityIds
        }, 'Community link prerequisites verified');
        if (
          platformWid(readiness.childMetadata.linkedParent) ===
          platformWid(pendingEntry.parentCommunityJid)
        ) {
          const alreadyLinkedPending = {
            ...pendingEntry,
            state: 'verify_only',
            // Child-positive evidence is authoritative enough to forbid a link
            // re-mutation even while the parent community list is still
            // propagating. Preserve the exhausted one-IQ mutation budget so a
            // later pair of negative reads can only escalate to an operator.
            mutationEpoch: COMMUNITY_MUTATION_MAX_EPOCHS,
            observationCount: 1,
            negativeObservationCount: 0,
            lastMutationOutcome: 'not_attempted',
            recordedAt: new Date().toISOString()
          } satisfies CommunityMutationLedgerEntry;
          await this.putCommunityMutationLedgerEntry(
            ledgerKey,
            alreadyLinkedPending,
            operationGeneration
          );
          throw this.communityMutationReconciliationError(
            alreadyLinkedPending,
            {
              state: 'unreadable',
              evidence: {
                attempt: 1,
                childParentCommunityJid: platformWid(readiness.childMetadata.linkedParent) || null,
                parentListsChild: false
              }
            },
            'verify_only',
            'Child metadata already names the requested parent, but the parent community does not yet list the child.',
            'not_attempted'
          );
        }
      }
    } catch (error) {
      if (error instanceof TransportCommunityLinkError) {
        throw error;
      }
      if (error instanceof TransportProviderUnavailableError && !pendingInviteClearStarted) {
        throw error;
      }
      const boundedPreparationFailure = pendingInviteClearStarted &&
        !pendingInviteClearCompleted;
      const observationBudgetExhausted = pendingEntry.observationCount >=
        COMMUNITY_VERIFY_ONLY_MAX_OBSERVATIONS;
      const operatorRequired = isPendingInviteV4ClearRowError(error) ||
        (boundedPreparationFailure && observationBudgetExhausted) ||
        (isCommunityLinkPreconditionError(error) && error.probe.blockers.some((blocker) => (
          blocker.code === 'child_is_community' ||
          blocker.code === 'child_linked_elsewhere' ||
          blocker.code === 'child_bot_not_participant' ||
          blocker.code === 'child_bot_not_admin' ||
          blocker.code === 'parent_not_community' ||
          blocker.code === 'parent_bot_not_participant' ||
          blocker.code === 'parent_bot_not_admin'
        ))) || observationBudgetExhausted;
      const readinessEntry = {
        ...pendingEntry,
        state: operatorRequired ? 'operator_required' : 'verify_only',
        mutationEpoch: Math.max(0, pendingEntry.mutationEpoch - 1),
        observationCount: Math.min(
          pendingEntry.observationCount + 1,
          COMMUNITY_VERIFY_ONLY_MAX_OBSERVATIONS
        ),
        negativeObservationCount: 0,
        lastMutationOutcome: 'not_attempted',
        recordedAt: new Date().toISOString()
      } satisfies CommunityMutationLedgerEntry;
      await this.putCommunityMutationLedgerEntry(
        ledgerKey,
        readinessEntry,
        operationGeneration
      );
      throw new TransportCommunityLinkError(
        pendingEntry.operation,
        this.host.providerId,
        platformWid(pendingEntry.childGroupJid),
        platformWid(pendingEntry.parentCommunityJid),
        'not_attempted',
        [{
          attempt: 1,
          childParentCommunityJid: null,
          parentListsChild: null,
          childMetadataError: errorMessage(error)
        }],
        normalizeRateLimitCause(this.host.providerId, 
          pendingEntry.operation === 'link' ? 'linkCommunityGroup' : 'unlinkCommunityGroup',
          error,
          'not_attempted'
        ),
        operatorRequired ? 'operator_required' : 'verify_only'
      );
    }

    await this.putCommunityMutationLedgerEntry(
      ledgerKey,
      pendingEntry,
      operationGeneration
    );

    let mutationDisposition: TransportCommunityLinkMutationDisposition = 'outcome_unknown';
    let mutationError: unknown;
    let lastMutationOutcome: CommunityMutationOutcome;
    try {
      this.assertCommunityMutationGeneration(operationGeneration);
      const socket = mutationSocket;
      this.assertCommunityMutationGeneration(operationGeneration);
      if (!this.host.isCurrentSocket(socket)) {
        throw this.communityMutationGenerationError(operationGeneration);
      }
      const mutation = await this.host.runNativeGroupMutation(() =>
        mutateCommunityGroup(
          socket,
          pendingEntry.operation,
          pendingEntry.childGroupJid,
          pendingEntry.parentCommunityJid,
          pendingEntry.hidden === true
        )
      );
      if (mutation.participantFailures.length > 0) {
        logger.warn({
          operation: pendingEntry.operation,
          childGroupJid: pendingEntry.childGroupJid,
          parentCommunityJid: pendingEntry.parentCommunityJid,
          participantFailures: mutation.participantFailures
        }, 'WhatsApp linked the community subgroup with participant-transfer failures');
      }
      if (!this.host.isCurrentSocket(socket)) {
        throw this.communityMutationGenerationError(operationGeneration);
      }
      this.assertCommunityMutationGeneration(operationGeneration);
      mutationDisposition = 'acknowledged';
      lastMutationOutcome = 'acknowledged';
    } catch (error) {
      mutationError = error;
      if (isCommunityMutationRowError(error) && error.scope === 'group') {
        mutationDisposition = 'not_attempted';
        lastMutationOutcome = 'rejected';
      } else {
        lastMutationOutcome = protocolIqErrorCode(error) === 429
          ? 'rate_overlimit'
          : 'outcome_unknown';
      }
      logger.warn(
        {
          err: error,
          operation: pendingEntry.operation,
          childGroupJid: pendingEntry.childGroupJid,
          parentCommunityJid: pendingEntry.parentCommunityJid,
          mutationEpoch: pendingEntry.mutationEpoch,
          ...(isCommunityMutationRowError(error)
            ? {
                whatsappMutationRowScope: error.scope,
                whatsappMutationRowStatusCode: error.statusCode
              }
            : {})
        },
        'Community mutation returned an error; verifying authoritative WhatsApp state'
      );
    }
    if (isCommunityMutationRowError(mutationError) && mutationError.scope === 'group') {
      const rejectedEntry = {
        ...pendingEntry,
        state: 'operator_required',
        observationCount: 0,
        negativeObservationCount: 0,
        lastMutationOutcome: 'rejected',
        recordedAt: new Date().toISOString()
      } satisfies CommunityMutationLedgerEntry;
      await this.putCommunityMutationLedgerEntry(
        ledgerKey,
        rejectedEntry,
        operationGeneration
      );
      throw new TransportCommunityLinkError(
        pendingEntry.operation,
        this.host.providerId,
        platformWid(pendingEntry.childGroupJid),
        platformWid(pendingEntry.parentCommunityJid),
        'not_attempted',
        [{
          attempt: 1,
          childParentCommunityJid: readiness?.child.linkedParent ?? null,
          parentListsChild: null,
          parentLinkedGroupsError: mutationError.message
        }],
        normalizeRateLimitCause(this.host.providerId, 
          pendingEntry.operation === 'link' ? 'linkCommunityGroup' : 'unlinkCommunityGroup',
          mutationError,
          mutationDisposition === 'not_attempted' ? 'rejected' : 'unknown'
        ),
        'operator_required'
      );
    }
    const verifyingEntry = {
      ...pendingEntry,
      state: 'verify_only',
      observationCount: 0,
      negativeObservationCount: 0,
      lastMutationOutcome,
      recordedAt: new Date().toISOString()
    } satisfies CommunityMutationLedgerEntry;
    await this.putCommunityMutationLedgerEntry(
      ledgerKey,
      verifyingEntry,
      operationGeneration
    );

    const throttledCause = mutationError === undefined
      ? undefined
      : normalizeRateLimitCause(this.host.providerId, 
        pendingEntry.operation === 'link' ? 'linkCommunityGroup' : 'unlinkCommunityGroup',
        mutationError,
        'unknown'
      );

    if (throttledCause && findTransportRateLimitError(throttledCause)) {
      // A provider throttle ends this logical call immediately. The durable
      // verify-only entry prevents replay; authoritative readback belongs to a
      // later recovery call after the account cooldown has elapsed.
      throw this.communityMutationReconciliationError(
        verifyingEntry,
        {
          state: 'unreadable',
          evidence: {
            attempt: 1,
            childParentCommunityJid: readiness?.child.linkedParent ?? null,
            parentListsChild: null,
            parentLinkedGroupsError: 'Readback deferred because the provider rate limit is active.'
          }
        },
        'verify_only',
        'The mutation was rate-limited; authoritative readback is deferred until after cooldown.',
        mutationDisposition,
        throttledCause
      );
    }

    let observation: CommunityLinkObservation;
    try {
      observation = await this.observeCommunityLink(
        pendingEntry.childGroupJid,
        pendingEntry.parentCommunityJid,
        operationGeneration
      );
    } catch (error) {
      const normalized = normalizeRateLimitCause(this.host.providerId, 
        pendingEntry.operation === 'link' ? 'linkCommunityGroup' : 'unlinkCommunityGroup',
        error,
        'rejected'
      );
      if (!findTransportRateLimitError(normalized)) {
        throw error;
      }
      throw this.communityMutationReconciliationError(
        verifyingEntry,
        {
          state: 'unreadable',
          evidence: {
            attempt: 1,
            childParentCommunityJid: readiness?.child.linkedParent ?? null,
            parentListsChild: null,
            parentLinkedGroupsError: 'Provider readback was rate-limited after the mutation.'
          }
        },
        'verify_only',
        'WhatsApp acknowledged the mutation, but verification was rate-limited and is deferred until cooldown.',
        mutationDisposition,
        normalized
      );
    }
    if (communityLinkObservationMatches(observation.state, pendingEntry.operation)) {
      if (throttledCause && findTransportRateLimitError(throttledCause)) {
        throw this.communityMutationReconciliationError(
          verifyingEntry,
          observation,
          'verify_only',
          'Readback confirmed the community state, but the provider throttle still requires an account cooldown.',
          'outcome_unknown',
          throttledCause
        );
      }
      await this.deleteCommunityMutationLedgerEntry(ledgerKey, operationGeneration);
      return;
    }
    const strictNegative = communityLinkObservationMatches(
      observation.state,
      oppositeCommunityMutation(pendingEntry.operation)
    );
    const observedEntry = {
      ...verifyingEntry,
      observationCount: 1,
      negativeObservationCount: strictNegative ? 1 : 0,
      state: observation.state === 'conflict' ? 'operator_required' : 'verify_only',
      recordedAt: new Date().toISOString()
    } satisfies CommunityMutationLedgerEntry;
    await this.putCommunityMutationLedgerEntry(
      ledgerKey,
      observedEntry,
      operationGeneration
    );
    throw this.communityMutationReconciliationError(
      observedEntry,
      observation,
      observedEntry.state === 'operator_required' ? 'operator_required' : 'verify_only',
      observedEntry.state === 'operator_required'
        ? 'WhatsApp reported a conflicting community parent after mutation.'
        : 'The mutation outcome is persisted for bounded readback-only verification.',
      mutationDisposition,
      mutationError
    );
  }

  private communityMutationReconciliationError(
    entry: CommunityMutationLedgerEntry,
    observation: CommunityLinkObservation,
    recoveryDisposition: 'verify_only' | 'mutation_allowed' | 'operator_required',
    message: string,
    mutationDisposition = communityMutationDisposition(entry),
    cause?: unknown
  ): TransportCommunityLinkError {
    const normalizedCause = cause === undefined
      ? new Error(
          `${message} Epoch ${entry.mutationEpoch}/${COMMUNITY_MUTATION_MAX_EPOCHS}; ` +
          `observation ${entry.observationCount}/${COMMUNITY_VERIFY_ONLY_MAX_OBSERVATIONS}; ` +
          `last outcome ${entry.lastMutationOutcome}.`
        )
      : normalizeRateLimitCause(this.host.providerId, 
          entry.operation === 'link' ? 'linkCommunityGroup' : 'unlinkCommunityGroup',
          cause,
          mutationDisposition === 'not_attempted' ? 'rejected' : 'unknown'
        );
    return new TransportCommunityLinkError(
      entry.operation,
      this.host.providerId,
      platformWid(entry.childGroupJid),
      platformWid(entry.parentCommunityJid),
      mutationDisposition,
      [observation.evidence],
      normalizedCause,
      recoveryDisposition
    );
  }

  private async observeCommunityLink(
    childGroupJid: string,
    parentCommunityJid: string,
    operationGeneration: number
  ): Promise<CommunityLinkObservation> {
    this.assertCommunityMutationGeneration(operationGeneration);
    const parentJid = platformWid(parentCommunityJid);
    const socket = await this.host.requireReadySocket();
    this.assertCommunityMutationGeneration(operationGeneration);
    if (!this.host.isCurrentSocket(socket)) {
      return {
        state: 'unreadable',
        evidence: {
          attempt: 1,
          childParentCommunityJid: null,
          parentListsChild: null,
          parentLinkedGroupsError: 'The WhatsApp session changed before parent link readback.'
        }
      };
    }
    const parentResult = await Promise.allSettled([
      fetchCommunityLinkedGroupJids(socket, parentCommunityJid)
    ]).then(([result]) => result!);
    this.assertCommunityMutationGeneration(operationGeneration);
    if (!this.host.isCurrentSocket(socket)) {
      return {
        state: 'unreadable',
        evidence: {
          attempt: 1,
          childParentCommunityJid: null,
          parentListsChild: null,
          parentLinkedGroupsError: 'The WhatsApp session changed during parent link readback.'
        }
      };
    }
    if (parentResult.status === 'rejected') {
      const normalized = normalizeRateLimitCause(this.host.providerId, 
        'communityLinkReadback',
        parentResult.reason,
        'rejected'
      );
      if (findTransportRateLimitError(normalized)) {
        throw normalized;
      }
      return {
        state: 'unreadable',
        evidence: {
          attempt: 1,
          childParentCommunityJid: null,
          parentListsChild: null,
          parentLinkedGroupsError: errorMessage(parentResult.reason)
        }
      };
    }
    const parentListsChild = parentResult.value.linkedGroupJids.some(
      (groupJid) => platformWid(groupJid) === platformWid(childGroupJid)
    );
    const childResult = await Promise.allSettled([
      socket.groupMetadata(childGroupJid)
    ]).then(([result]) => result!);
    this.assertCommunityMutationGeneration(operationGeneration);
    if (!this.host.isCurrentSocket(socket)) {
      return {
        state: 'unreadable',
        evidence: {
          attempt: 1,
          childParentCommunityJid: null,
          parentListsChild,
          childMetadataError: 'The WhatsApp session changed during child link readback.'
        }
      };
    }
    let evidence: TransportCommunityLinkVerificationEvidence;
    if (childResult.status === 'rejected') {
      const normalized = normalizeRateLimitCause(this.host.providerId, 
        'communityLinkReadback',
        childResult.reason,
        'rejected'
      );
      if (findTransportRateLimitError(normalized)) {
        throw normalized;
      }
    }
    if (
      childResult.status === 'fulfilled' &&
      platformWid(childResult.value.id) === platformWid(childGroupJid)
    ) {
      this.host.rememberGroups([childResult.value]);
      evidence = {
        attempt: 1,
        childParentCommunityJid: platformWid(childResult.value.linkedParent) || null,
        parentListsChild
      };
      if (
        evidence.childParentCommunityJid &&
        evidence.childParentCommunityJid !== parentJid
      ) {
        return { state: 'conflict', evidence };
      }
    } else {
      evidence = {
        attempt: 1,
        childParentCommunityJid: null,
        parentListsChild,
        childMetadataError: childResult.status === 'rejected'
          ? errorMessage(childResult.reason)
          : `Group metadata did not identify ${childGroupJid}.`
      };
    }
    if (parentListsChild) {
      return { state: 'linked', evidence };
    }
    return {
      state: evidence.childMetadataError || evidence.childParentCommunityJid === parentJid
        ? 'unreadable'
        : 'unlinked',
      evidence
    };
  }

  private async communityMutationLedgerEntry(
    key: string,
    operationGeneration: number
  ): Promise<CommunityMutationLedgerEntry | undefined> {
    const ledger = await this.loadCommunityMutationLedger(operationGeneration);
    this.assertCommunityMutationGeneration(operationGeneration);
    return ledger.get(key);
  }

  private async putCommunityMutationLedgerEntry(
    key: string,
    entry: CommunityMutationLedgerEntry,
    operationGeneration: number
  ): Promise<void> {
    const ledger = await this.loadCommunityMutationLedger(operationGeneration);
    this.assertCommunityMutationGeneration(operationGeneration);
    const previous = ledger.get(key);
    ledger.set(key, entry);
    try {
      await this.persistCommunityMutationLedger(ledger, operationGeneration);
    } catch (error) {
      if (previous) {
        ledger.set(key, previous);
      } else {
        ledger.delete(key);
      }
      throw error;
    }
  }

  private async deleteCommunityMutationLedgerEntry(
    key: string,
    operationGeneration: number
  ): Promise<void> {
    const ledger = await this.loadCommunityMutationLedger(operationGeneration);
    this.assertCommunityMutationGeneration(operationGeneration);
    const previous = ledger.get(key);
    if (!previous) {
      return;
    }
    ledger.delete(key);
    try {
      await this.persistCommunityMutationLedger(ledger, operationGeneration);
    } catch (error) {
      ledger.set(key, previous);
      throw error;
    }
  }

  private async loadCommunityMutationLedger(
    operationGeneration: number
  ): Promise<Map<string, CommunityMutationLedgerEntry>> {
    this.assertCommunityMutationGeneration(operationGeneration);
    if (this.communityMutationLedger) {
      return this.communityMutationLedger;
    }
    let parsed: unknown;
    try {
      parsed = await this.host.ledgerStore.load();
    } catch (error) {
      throw new TransportProviderUnavailableError(
        this.host.providerId,
        `Unable to read the durable community mutation ledger: ${errorMessage(error)}`
      );
    }
    this.assertCommunityMutationGeneration(operationGeneration);
    if (parsed === undefined) {
      this.communityMutationLedger = new Map();
      return this.communityMutationLedger;
    }
    const entries = parseCommunityMutationLedgerFile(this.host.providerId, parsed);
    this.communityMutationLedger = new Map(
      entries.map((entry) => [
        communityMutationLedgerKey(entry.childGroupJid, entry.parentCommunityJid),
        entry
      ])
    );
    return this.communityMutationLedger;
  }

  private async persistCommunityMutationLedger(
    ledger: ReadonlyMap<string, CommunityMutationLedgerEntry>,
    operationGeneration: number
  ): Promise<void> {
    this.assertCommunityMutationGeneration(operationGeneration);
    const payload: CommunityMutationLedgerFile = {
      version: 1,
      entries: [...ledger.values()]
    };
    // The store's commit is the durable commit point. Check the lifecycle just before it, never
    // after: callers would otherwise roll the in-memory map back while the store kept the entry.
    await this.host.ledgerStore.save(payload, () => this.assertCommunityMutationGeneration(operationGeneration));
  }
}

function createdCommunityCandidateGroupResult(
  result: CommunityCandidateCreateResult,
  fallbackTitle: string
): CreatedGroup {
  const outcome = result.creatorOutcome;
  const inviteEvidence = outcome.invite ?? outcome.addRequest;
  return {
    chatId: platformWid(result.groupJid),
    title: result.subject || fallbackTitle,
    participants: {
      [outcome.requestedJid]: {
        ...(outcome.errorCode !== null ? { statusCode: outcome.errorCode } : {}),
        ...(!outcome.acceptedAtCreation
          ? {
              message: outcome.errorCode === null
                ? 'WhatsApp group-create returned no correlated initiating-creator row.'
                : `WhatsApp group-create returned initiating-creator status ${outcome.errorCode}` +
                  `${inviteEvidence ? ' with pending invite evidence.' : '.'}`
            }
          : {}),
        isGroupCreator: false,
        // Raw invite/add_request evidence is not proof that an invite was
        // delivered. Only the durable whatsmeow reconciliation may set this.
        isInviteV4Sent: false
      }
    }
  };
}

function createdCommunityCandidateGroupResultFromEnvelope(
  envelope: CommunityCandidateCreatedEnvelope,
  fallbackTitle: string,
  creatorEvidence: GroupParticipantIdentityEvidence
): CreatedGroup {
  return {
    chatId: platformWid(envelope.groupJid),
    title: envelope.subject || fallbackTitle,
    participants: {
      [creatorEvidence.providerTargets.baileys]: {
        message:
          'WhatsApp returned an exact community subgroup, but its initiating-creator result could not be validated.',
        isGroupCreator: false,
        isInviteV4Sent: false,
        requiredCreatorMembershipStatus: 'initial_create_missing'
      }
    }
  };
}

function withMissingCommunitySubgroupCreator(
  created: CreatedGroup,
  creatorEvidence: GroupParticipantIdentityEvidence
): CreatedGroup {
  const creatorJid = creatorEvidence.providerTargets.baileys;
  return {
    ...created,
    participants: {
      ...created.participants,
      [creatorJid]: {
        ...created.participants[creatorJid],
        message:
          'WhatsApp created the community subgroup but fresh metadata did not confirm the initiating creator as a member; creator reconciliation is required.',
        isGroupCreator: false,
        isInviteV4Sent: false,
        requiredCreatorMembershipStatus: 'initial_create_missing'
      }
    }
  };
}

function withConfirmedCommunitySubgroupCreator(
  created: CreatedGroup,
  creatorEvidence: GroupParticipantIdentityEvidence
): CreatedGroup {
  const creatorJid = creatorEvidence.providerTargets.baileys;
  const rawOutcome = created.participants[creatorJid];
  return {
    ...created,
    participants: {
      ...created.participants,
      [creatorJid]: {
        statusCode: rawOutcome?.statusCode === 429 ? 429 : 200,
        message: rawOutcome?.message
          ? `Fresh group metadata confirmed the initiating creator as a member. Raw create outcome: ${rawOutcome.message}`
          : 'Fresh group metadata confirmed the initiating creator as a member.',
        isGroupCreator: false,
        isInviteV4Sent: false,
        requiredCreatorMembershipStatus: 'membership_confirmed'
      }
    }
  };
}

function withPendingCommunitySubgroupCreatorVerification(
  created: CreatedGroup,
  creatorEvidence: GroupParticipantIdentityEvidence
): CreatedGroup {
  const creatorJid = creatorEvidence.providerTargets.baileys;
  const rawOutcome = created.participants[creatorJid];
  return {
    ...created,
    participants: {
      ...created.participants,
      [creatorJid]: {
        ...rawOutcome,
        message: rawOutcome?.message
          ? `Fresh initiating-creator membership verification did not complete. Raw create outcome: ${rawOutcome.message}`
          : 'Fresh initiating-creator membership verification did not complete.',
        isGroupCreator: false,
        isInviteV4Sent: false,
        requiredCreatorMembershipStatus: 'technical_retry_pending'
      }
    }
  };
}

function communitySubgroupCandidateResult(
  created: CreatedGroup,
  parentCommunityJid: string,
  creatorEvidence: GroupParticipantIdentityEvidence
): CreatedCommunitySubgroupCandidate {
  return {
    ...created,
    intendedParentCommunityJid: platformWid(parentCommunityJid),
    requiredCreator: {
      identityId: creatorEvidence.identityId,
      participantWid: creatorEvidence.providerTargets.baileys,
      evidenceDigest: creatorEvidence.evidenceDigest
    }
  };
}

function communityMutationLedgerKey(childGroupJid: string, parentCommunityJid: string): string {
  return `${platformWid(parentCommunityJid)}:${platformWid(childGroupJid)}`;
}

function communityLinkObservationMatches(
  state: CommunityLinkObservationState,
  operation: CommunityMutationOperation
): boolean {
  return operation === 'link' ? state === 'linked' : state === 'unlinked';
}

function oppositeCommunityMutation(
  operation: CommunityMutationOperation
): CommunityMutationOperation {
  return operation === 'link' ? 'unlink' : 'link';
}

function communityMutationDisposition(
  entry: CommunityMutationLedgerEntry
): TransportCommunityLinkMutationDisposition {
  return entry.lastMutationOutcome === 'not_attempted'
    || entry.lastMutationOutcome === 'rejected'
    ? 'not_attempted'
    : entry.lastMutationOutcome === 'acknowledged'
      ? 'acknowledged'
      : 'outcome_unknown';
}

function parseCommunityMutationLedgerFile(providerId: CommunityOperationsHost['providerId'], value: unknown): CommunityMutationLedgerEntry[] {
  if (!isRecord(value) || value.version !== 1 || !Array.isArray(value.entries)) {
    throw new TransportProviderUnavailableError(
      providerId,
      'The durable Community mutation ledger has an invalid format.'
    );
  }
  const entries: CommunityMutationLedgerEntry[] = [];
  const keys = new Set<string>();
  for (const valueEntry of value.entries) {
    if (
      !isRecord(valueEntry) ||
      (valueEntry.operation !== 'link' && valueEntry.operation !== 'unlink') ||
      !isCommunityMutationLedgerState(valueEntry.state) ||
      !isCommunityMutationOutcome(valueEntry.lastMutationOutcome) ||
      (valueEntry.readbackOnly !== undefined && valueEntry.readbackOnly !== true) ||
      (valueEntry.hidden !== undefined && (valueEntry.hidden !== true || valueEntry.operation !== 'link')) ||
      (valueEntry.readbackOnly === true && (
        valueEntry.operation !== 'link' ||
        valueEntry.mutationEpoch !== COMMUNITY_MUTATION_MAX_EPOCHS ||
        valueEntry.state === 'pending' ||
        valueEntry.state === 'mutation_allowed'
      )) ||
      typeof valueEntry.childGroupJid !== 'string' ||
      typeof valueEntry.parentCommunityJid !== 'string' ||
      !isIntegerInRange(valueEntry.mutationEpoch, 0, COMMUNITY_MUTATION_MAX_EPOCHS) ||
      !isIntegerInRange(
        valueEntry.observationCount,
        0,
        COMMUNITY_VERIFY_ONLY_MAX_OBSERVATIONS
      ) ||
      !isIntegerInRange(
        valueEntry.negativeObservationCount,
        0,
        COMMUNITY_STABLE_NEGATIVE_OBSERVATIONS
      ) ||
      typeof valueEntry.recordedAt !== 'string' ||
      !Number.isFinite(Date.parse(valueEntry.recordedAt))
    ) {
      throw new TransportProviderUnavailableError(
        providerId,
        'The durable Community mutation ledger contains an invalid entry.'
      );
    }
    const readbackOnly = valueEntry.readbackOnly === true || (
      valueEntry.operation === 'link' &&
      valueEntry.mutationEpoch === COMMUNITY_MUTATION_MAX_EPOCHS &&
      valueEntry.lastMutationOutcome === 'not_attempted'
    );
    const childGroupJid = requireGroupJid(valueEntry.childGroupJid);
    const parentCommunityJid = requireGroupJid(valueEntry.parentCommunityJid);
    const key = communityMutationLedgerKey(childGroupJid, parentCommunityJid);
    if (keys.has(key)) {
      throw new TransportProviderUnavailableError(
        providerId,
        `The durable Community mutation ledger contains duplicate entry ${key}.`
      );
    }
    keys.add(key);
    entries.push({
      operation: valueEntry.operation,
      ...(valueEntry.hidden === true ? { hidden: true } : {}),
      childGroupJid,
      parentCommunityJid,
      state: valueEntry.state,
      mutationEpoch: valueEntry.mutationEpoch,
      observationCount: valueEntry.observationCount,
      negativeObservationCount: valueEntry.negativeObservationCount,
      lastMutationOutcome: valueEntry.lastMutationOutcome,
      ...(readbackOnly ? { readbackOnly: true as const } : {}),
      recordedAt: valueEntry.recordedAt
    });
  }
  return entries;
}

function isCommunityMutationLedgerState(
  value: unknown
): value is CommunityMutationLedgerState {
  return value === 'pending' ||
    value === 'verify_only' ||
    value === 'mutation_allowed' ||
    value === 'operator_required';
}

function isCommunityMutationOutcome(
  value: unknown
): value is CommunityMutationOutcome {
  return value === 'not_attempted' ||
    value === 'pending' ||
    value === 'acknowledged' ||
    value === 'rejected' ||
    value === 'rate_overlimit' ||
    value === 'outcome_unknown';
}

function isIntegerInRange(value: unknown, minimum: number, maximum: number): value is number {
  return typeof value === 'number' &&
    Number.isInteger(value) &&
    value >= minimum &&
    value <= maximum;
}

function communitySubgroupPreCreateError(providerId: CommunityOperationsHost['providerId'], input: {
  title: string;
  participantCount: number;
  parentCommunityJid: string;
  phase: 'validate_request' | 'require_provider' | 'validate_parent' | 'group_create';
  certainty: 'not_created' | 'unknown';
  error: unknown;
}): TransportCommunitySubgroupPreCreateError {
  const statusCode = protocolIqErrorCode(input.error) ?? disconnectStatusCode(input.error);
  const serverError = errorMessage(input.error).trim();
  const cause = normalizeRateLimitCause(providerId, 
    'createCommunitySubgroupCandidate',
    input.error,
    input.phase !== 'group_create'
      ? 'not_attempted'
      : input.certainty === 'not_created'
        ? 'rejected'
        : 'unknown'
  );
  return new TransportCommunitySubgroupPreCreateError(
    providerId,
    input.parentCommunityJid,
    input.certainty,
    {
      phase: input.phase,
      title: input.title,
      participantCount: input.participantCount,
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(serverError ? { serverError } : {})
    },
    cause
  );
}

function isDefinitiveGroupCreateRejection(error: unknown): boolean {
  const statusCode = protocolIqErrorCode(error);
  return statusCode === 400 || statusCode === 429;
}

function platformWid(jid: string | null | undefined): string {
  const trimmed = String(jid ?? '').trim();
  if (!trimmed) {
    return '';
  }
  return trimmed
    .replace(/^(\d+):\d+@s\.whatsapp\.net$/i, '$1@s.whatsapp.net')
    .replace(/^(\d+):\d+@lid$/i, '$1@lid');
}

function requireProviderJid(wid: string): string {
  const normalized = String(wid).trim();
  if (normalized.endsWith('@c.us')) {
    throw new Error('Community operations received a non-authoritative @c.us address. Route identity addresses through IdentityAddressService.');
  }
  return normalized;
}

function requireGroupJid(wid: string): string {
  const normalized = requireProviderJid(wid);
  if (!/^[^@:\s]+@g\.us$/.test(normalized)) {
    throw new Error(`The community mutation requires an exact @g.us JID, received ${normalized || wid}.`);
  }
  return normalized;
}

function requirePhoneNumberParticipantJid(wid: string): string {
  const normalized = String(wid).trim();
  if (!/^\d+@s\.whatsapp\.net$/i.test(normalized)) {
    throw new Error(
      `Group participant ${normalized || wid} is not an authoritative PN JID. ` +
      'Resolve group participant addresses through IdentityAddressService.'
    );
  }
  return normalized;
}

function requirePendingInviteParticipantJid(wid: string): string {
  const normalized = platformWid(wid);
  if (!/^\d+@(s\.whatsapp\.net|lid)$/i.test(normalized)) {
    throw new Error(
      `Pending invite-v4 participant ${normalized || wid} is not an exact numeric user JID. ` +
      'Pass only the authoritative JID captured from the invite-v4 outcome.'
    );
  }
  return normalized;
}


function normalizeRateLimitCause(
  providerId: CommunityOperationsHost['providerId'],
  method: string,
  error: unknown,
  outcome: TransportRateLimitOutcome
): unknown {
  return normalizeStructuredTransportRateLimitError(error, { providerId, method, outcome });
}

/** A connection-level status code, as the session reports a closed or failed connection. */
function disconnectStatusCode(error: unknown): number | undefined {
  return isRecord(error) && isRecord(error.output) && typeof error.output.statusCode === 'number'
    ? error.output.statusCode
    : isRecord(error) && typeof error.statusCode === 'number'
      ? error.statusCode
      : undefined;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

