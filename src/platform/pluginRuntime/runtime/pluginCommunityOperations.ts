import { CommunitySuggestionTargetInput, CommunitySuggestionTarget, PluginCommunityOperations } from '../../../../packages/plugin-sdk/src/managed-group-operations';
export { type CommunitySuggestionTargetInput, type CommunitySuggestionTarget, type PluginCommunityOperations } from '../../../../packages/plugin-sdk/src/managed-group-operations';
import { notifyRequiredCreator } from './requiredCreatorNotice';
import type { TranslateFn } from '../../../../packages/plugin-sdk/src/i18n';
import { ManagedCommunitySubgroupProvisioningStage, ManagedCommunitySubgroupProvisioningContext, ManagedCommunitySubgroupPreCreateContext, ManagedCommunitySubgroupProvisioningError, ManagedCommunitySubgroupPreCreateError, isManagedCommunitySubgroupProvisioningError, isManagedCommunitySubgroupPreCreateError } from '../../../../packages/plugin-sdk/src/community-errors';
export { type ManagedCommunitySubgroupProvisioningStage, type ManagedCommunitySubgroupProvisioningContext, type ManagedCommunitySubgroupPreCreateContext, ManagedCommunitySubgroupProvisioningError, ManagedCommunitySubgroupPreCreateError, isManagedCommunitySubgroupProvisioningError, isManagedCommunitySubgroupPreCreateError } from '../../../../packages/plugin-sdk/src/community-errors';
import type { ManagedCommunitySubgroupProvisioningResult, ManagedCommunitySubgroupCandidateResult, ManagedCommunitySubgroupConfigurationResult, CompleteManagedCommunitySubgroupInput, ConfigureManagedCommunitySubgroupInput, ReconcileManagedCommunitySubgroupCreatorInput, ManagedCommunitySubgroupCreationPolicy, PluginCommunitySubgroupOperations } from '../../../../packages/plugin-sdk/src/community-operations';
export type { ManagedCommunitySubgroupProvisioningResult, ManagedCommunitySubgroupCandidateResult, ManagedCommunitySubgroupConfigurationResult, CompleteManagedCommunitySubgroupInput, ConfigureManagedCommunitySubgroupInput, ReconcileManagedCommunitySubgroupCreatorInput, ManagedCommunitySubgroupCreationPolicy } from '../../../../packages/plugin-sdk/src/community-operations';
import { setTimeout as sleep } from 'node:timers/promises';
import type { PrismaClient } from '@prisma/client';
import { EnrollmentStatus, UnitKind } from '@prisma/client';
import { createAuditRow } from '../../audit/auditLog';
import { usableUnitWhere } from '../../governance/units/sharedProfiles';
import type { ChatArchiveReplayResult, ChatArchiveService } from '../../chatArchive';
import type { RuntimeConfigService } from '../../config/configModel';
import type { AppConfig } from '../../config/runtimeConfig';
import { dismantleManagedGroupWithArchiveReplay } from '../../governance/groups/groupDismantleRunner';
import type { DismantleManagedGroupResult } from '../../governance/groups/groupLifecycle';
import type { GroupManager } from '../../governance/groups/groupManager';
import type {
  AddParticipantResult,
  CreatedCommunitySubgroupCandidate,
  CreatedGroup,
  CreatedGroupParticipantResult,
  ManagedCommunitySubgroup,
  PersistedRequiredCreatorReference,
  RequiredCreatorBinding,
  TransportAdapter
} from '../../transport/transportTypes';
import {
  communityLinkPreconditionReason,
  communityLinkMutationDisposition,
  communityLinkRecoveryDisposition,
  isTransportCommunitySubgroupCandidateCreationError,
  isTransportCommunitySubgroupPreCreateError,
  TransportCommunityLinkPreconditionError,
  type TransportCommunityLinkMutationDisposition,
  type TransportCommunityLinkPreconditionReason,
  type TransportCommunityLinkRecoveryDisposition,
  type TransportCommunitySubgroupPreCreateCertainty,
  type TransportCommunitySubgroupPreCreateDetails
} from '../../transport/transportErrors';
import type { IdentityAddressService } from '../../identity/identityAddressService';
import type { GroupParticipantIdentityEvidence } from '../../identity/groupParticipantIdentityEvidence';
import {
  reconcileRequiredCommunitySubgroupCreator,
  verifyRequiredCommunitySubgroupCreator
} from './requiredCommunitySubgroupCreator';

export interface PluginCommunityOperationsDeps {
  db: PrismaClient;
  whatsAppAccountId: string;
  runtimeBindingId?: string | undefined;
  config: AppConfig;
  runtimeConfig: RuntimeConfigService;
  groups: GroupManager;
  transport: TransportAdapter;
  identityAddresses: Pick<
    IdentityAddressService,
    | 'resolveStableIdentity'
    | 'resolveGroupParticipantEvidenceByIdentityId'
    | 'correlateGroupParticipantEvidence'
    | 'resolveStableIdentityById'
  >;
  chatArchive: ChatArchiveService;
  /**
   * Core API 0.3.103: the person's translator for the host's notice to a required creator the bot could not add
   * (requiredCreatorNotice.ts). Without it no notice is sent.
   */
  translatorForIdentity?: ((identityId: string, scopeId?: string | undefined) => Promise<TranslateFn>) | undefined;
}

/** Tells a blocked required creator how to join; never hides the provisioning error the caller is about to get. */
async function noticeRequiredCreator(
  deps: PluginCommunityOperationsDeps,
  scopeId: string | undefined,
  created: ManagedCommunitySubgroup,
  reason: TransportCommunityLinkPreconditionReason
): Promise<void> {
  if (!deps.translatorForIdentity) return;
  try {
    await notifyRequiredCreator({
      transport: deps.transport,
      identityAddresses: deps.identityAddresses,
      translatorForIdentity: deps.translatorForIdentity
    }, { scopeId, created, reason });
  } catch (error) {
    await createAuditRow(deps.db, {
      ...(scopeId ? { scopeId } : {}),
      action: 'community_subgroup.creator_notice.failed',
      targetJson: { chatId: created.chatId },
      metadataJson: { reason, error: error instanceof Error ? error.message : String(error) }
    }).catch(() => undefined);
  }
}





















export function createPluginCommunityOperations(
  deps: PluginCommunityOperationsDeps
): PluginCommunityOperations {
  const runtimeBindingId = deps.runtimeBindingId ?? deps.config.RUNTIME_BINDING_ID;
  const reconcileParentCommunityPolicy = parentCommunityPolicyReconciler(deps.transport);
  const communityGroupWidForScope = async (scopeId: string): Promise<string | undefined> => {
    const group = await deps.db.groupRegistry.findFirst({
      where: {
        runtimeBindingId,
        topologyCoverageGrants: { some: { enabled: true } },
        chatProfiles: {
          some: {
            botProfileId: scopeId,
            directlyAttached: true
          }
        }
      },
      select: { chatId: true }
    });
    if (group) return group.chatId;
    // Unit topology is readable by a serving member without delegating coverage writes.
    const unit = await deps.db.unit?.findFirst({
      where: { id: scopeId, ...usableUnitWhere(deps.whatsAppAccountId), kind: 'COMMUNITY' },
      select: { rootChatId: true }
    });
    if (!unit?.rootChatId) return undefined;
    const enrolled = await deps.db.groupRegistry.findFirst({
      where: { runtimeBindingId, chatId: unit.rootChatId, enrollmentStatus: EnrollmentStatus.ENROLLED },
      select: { chatId: true }
    });
    return enrolled?.chatId;
  };

  const resolveCommunitySuggestionTarget = async (
    input: CommunitySuggestionTargetInput
  ): Promise<CommunitySuggestionTarget> => {
    const scopeId = requireExactValue(input.scopeId, 'scopeId');
    // Bot Profiles v2: the scope is a unit, whichever bot set it up; a community unit's community is its root chat.
    const unit = await deps.db.unit.findFirst({ where: { id: scopeId, ...usableUnitWhere(deps.whatsAppAccountId) }, select: { id: true, kind: true, rootChatId: true } });
    const scope = unit !== undefined ? unit : await deps.db.botProfile.findFirst({
      where: {
        id: scopeId,
        whatsAppAccountId: deps.whatsAppAccountId
      },
      select: { id: true }
    });
    if (!scope) {
      throw new Error(`Scope ${scopeId} does not belong to this WhatsApp account.`);
    }

    const requestedCommunityJid = input.communityJid === undefined
      ? undefined
      : requireExactGroupJid(input.communityJid, 'communityJid');
    let communityJid: string;
    if (requestedCommunityJid) {
      const exactParent = await deps.db.groupRegistry.findFirst({
        where: {
          runtimeBindingId,
          chatId: requestedCommunityJid
        },
        select: { chatId: true }
      });
      if (!exactParent) {
        throw new Error(
          `Community ${requestedCommunityJid} does not belong to this WhatsApp runtime.`
        );
      }
      communityJid = requireExactGroupJid(exactParent.chatId, 'resolved communityJid');
    } else {
      const parents = await deps.db.groupRegistry.findMany({
        where: {
          runtimeBindingId,
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          topologyCoverageGrants: { some: { enabled: true } },
          ...(unit?.kind === UnitKind.COMMUNITY && unit.rootChatId ? { chatId: unit.rootChatId } : {
            chatProfiles: {
              some: {
                botProfileId: scopeId,
                directlyAttached: true
              }
            }
          })
        },
        orderBy: { chatId: 'asc' },
        select: { chatId: true }
      });
      if (parents.length !== 1 || !parents[0]) {
        throw new Error(
          `Scope ${scopeId} must have exactly one directly attached enabled community; found ${parents.length}.`
        );
      }
      communityJid = requireExactGroupJid(parents[0].chatId, 'resolved communityJid');
    }

    const [parentMetadata, parentCapabilities] = await Promise.all([
      deps.transport.getGroupMetadataSnapshot(communityJid),
      deps.transport.getGroupCapabilities(communityJid)
    ]);
    if (parentMetadata.chatId !== communityJid || parentMetadata.isCommunity !== true) {
      throw new Error(`Group ${communityJid} is not a live exact community parent.`);
    }
    if (!parentCapabilities.botIsAdmin) {
      throw new Error(`The bot is not an administrator of community ${communityJid}.`);
    }

    const candidates = await deps.db.groupRegistry.findMany({
      where: {
        runtimeBindingId,
        enrollmentStatus: EnrollmentStatus.ENROLLED,
        communityMetadata: {
          is: {
            linkedParentChatId: communityJid
          }
        }
      },
      orderBy: [
        { displayName: 'asc' },
        { chatId: 'asc' }
      ],
      select: { chatId: true }
    });
    for (const candidate of candidates) {
      const candidateJid = requireExactGroupJid(
        candidate.chatId,
        'resolved joinedSubgroupHintJid'
      );
      const [metadata, capabilities] = await Promise.all([
        deps.transport.getGroupMetadataSnapshot(candidateJid).catch(() => undefined),
        deps.transport.getGroupCapabilities(candidateJid).catch(() => undefined)
      ]);
      if (
        metadata?.chatId === candidateJid
        && metadata.linkedParent === communityJid
        && metadata.isCommunity !== true
        && capabilities?.botIsMember === true
      ) {
        return {
          communityJid,
          joinedSubgroupHintJid: candidateJid
        };
      }
    }
    throw new Error(`Community ${communityJid} has no verified live joined subgroup query hint.`);
  };

  return {
    communityGroupWidForScope(scopeId) {
      return communityGroupWidForScope(scopeId);
    },

    async communityAnnouncementGroupWidForScope(scopeId) {
      const communityGroupWid = await communityGroupWidForScope(scopeId);
      if (!communityGroupWid) {
        return undefined;
      }
      const announcementGroup = await deps.db.groupRegistry.findFirst({
        where: {
          runtimeBindingId,
          enrollmentStatus: EnrollmentStatus.ENROLLED,
          communityMetadata: {
            is: {
              linkedParentChatId: communityGroupWid,
              isCommunityAnnounce: true
            }
          }
        },
        orderBy: { displayName: 'asc' },
        select: { chatId: true }
      });
      return announcementGroup?.chatId ?? communityGroupWid;
    },

    resolveCommunitySuggestionTarget(input) {
      return resolveCommunitySuggestionTarget(input);
    },

    async communityParentGroupWidForGroup(groupWid) {
      const metadata = await deps.transport.getGroupMetadataSnapshot(groupWid).catch(() => undefined);
      return metadata?.linkedParent && metadata.linkedParent !== groupWid
        ? metadata.linkedParent
        : undefined;
    },

    async isCommunityChildGroup(groupWid) {
      const metadata = await deps.transport.getGroupMetadataSnapshot(groupWid).catch(() => undefined);
      return Boolean(metadata?.linkedParent && metadata.linkedParent !== groupWid && metadata.isCommunity !== true);
    },

    async createGroup(input) {
      const participantWids = await groupCreateParticipantWids(deps.identityAddresses, input.participantWids);
      return deps.transport.createGroup(input.title, participantWids, {
        ...(input.autoSendInviteV4 !== undefined ? { autoSendInviteV4: input.autoSendInviteV4 } : {}),
        isRestrict: true
      });
    },

    async createManagedCommunitySubgroupCandidate(input) {
      const title = input.title.trim();
      const creatorIdentityId = input.creatorIdentityId.trim();
      if (!title) {
        throw new Error('Subgroup title is required.');
      }
      if (!creatorIdentityId) {
        throw new Error('Subgroup creator identity is required.');
      }
      let creatorEvidence: GroupParticipantIdentityEvidence;
      try {
        creatorEvidence = await deps.identityAddresses
          .resolveGroupParticipantEvidenceByIdentityId(creatorIdentityId);
      } catch (error) {
        throw new ManagedCommunitySubgroupPreCreateError({
          scopeId: input.scopeId,
          parentCommunityWid: input.parentCommunityWid,
          title,
          creatorIdentityId,
          providerId: 'platform.identity-address-service',
          certainty: 'not_created',
          details: {
            phase: 'validate_request',
            title,
            participantCount: 1,
            serverError: errorMessage(error)
          }
        }, error);
      }
      const requiredCreator = requiredCreatorBindingFromEvidence(creatorEvidence);
      let created: CreatedCommunitySubgroupCandidate;
      try {
        created = await deps.transport.createCommunitySubgroupCandidate(
          title,
          input.parentCommunityWid,
          creatorEvidence,
          ...(input.membershipApprovalMode ? [true] as const : [])
        );
      } catch (error) {
        if (isTransportCommunitySubgroupPreCreateError(error)) {
          throw new ManagedCommunitySubgroupPreCreateError({
            scopeId: input.scopeId,
            parentCommunityWid: input.parentCommunityWid,
            title,
            creatorIdentityId,
            providerId: error.providerId,
            certainty: error.certainty,
            details: error.details
          }, error);
        }
        if (isTransportCommunitySubgroupCandidateCreationError(error)) {
          assertRequiredCreatorBinding(error.created.requiredCreator, requiredCreator);
          return checkpointIncompleteCommunitySubgroupCandidate(deps, {
            scopeId: input.scopeId,
            parentCommunityWid: input.parentCommunityWid,
            created: error.created,
            cause: error
          });
        }
        throw new Error(`Failed while creating community subgroup candidate: ${errorMessage(error)}`, { cause: error });
      }
      assertRequiredCreatorBinding(created.requiredCreator, requiredCreator);
      await createPostCreateSubgroupStage(
        'create_candidate',
        {
          scopeId: input.scopeId,
          parentCommunityWid: input.parentCommunityWid,
          created,
          standaloneRegistered: false,
          attendeesReconciled: false,
          communityLinkConfirmed: false,
          linkedChildRegistered: false
        },
        async () => {
          if (created.intendedParentCommunityJid !== input.parentCommunityWid) {
            throw new Error(
              `The transport returned an invalid community subgroup candidate for ${created.chatId}: ` +
              `expected intended parent ${input.parentCommunityWid}.`
            );
          }
        }
      );
      if (!created.title.trim()) {
        created = { ...created, title };
      }
      await createPostCreateSubgroupStage(
        'register_standalone',
        {
          scopeId: input.scopeId,
          parentCommunityWid: input.parentCommunityWid,
          created,
          standaloneRegistered: false,
          attendeesReconciled: false,
          communityLinkConfirmed: false,
          linkedChildRegistered: false
        },
        () => deps.groups.attach(input.scopeId, created.chatId, created.title)
      );
      return { created };
    },

    async reconcileManagedCommunitySubgroupCreator(input) {
      const chatId = input.chatId.trim();
      const title = input.title.trim();
      if (!chatId) {
        throw new Error('Existing subgroup chat ID is required.');
      }
      if (!title) {
        throw new Error('Subgroup title is required.');
      }
      let creatorEvidence: GroupParticipantIdentityEvidence;
      try {
        creatorEvidence = await authoritativeRequiredCreatorEvidence(
          deps.identityAddresses,
          input.requiredCreator
        );
      } catch (error) {
        throw new TransportCommunityLinkPreconditionError(
          chatId,
          input.parentCommunityWid,
          'creator_membership_unreadable',
          `Required creator identity ${input.requiredCreator.identityId} could not be hydrated from authoritative participant evidence: ${errorMessage(error)}`,
          { cause: error }
        );
      }
      const requiredCreator = requiredCreatorBindingFromEvidence(creatorEvidence);
      const participants = rekeyPersistedRequiredCreatorOutcome(
        input.participants,
        input.requiredCreator,
        requiredCreator
      );
      let created = existingCreatedGroup(
        chatId,
        title,
        [],
        participants,
        requiredCreator
      );
      const provisioning: ManagedCommunitySubgroupProvisioningContext = {
        scopeId: input.scopeId,
        parentCommunityWid: input.parentCommunityWid,
        created,
        standaloneRegistered: true,
        attendeesReconciled: false,
        communityLinkConfirmed: false,
        linkedChildRegistered: false
      };
      let reconciliation;
      try {
        reconciliation = await reconcileRequiredCommunitySubgroupCreator(
          deps.transport,
          deps.identityAddresses,
          created
        );
      } catch (error) {
        throw new ManagedCommunitySubgroupProvisioningError(
          'reconcile_creator',
          snapshotManagedCommunitySubgroupProvisioningContext(provisioning),
          error
        );
      }
      created = reconciliation.created;
      if (reconciliation.status === 'blocked') {
        await noticeRequiredCreator(deps, input.scopeId, created, reconciliation.preconditionReason);
        throw new ManagedCommunitySubgroupProvisioningError(
          'reconcile_creator',
          snapshotManagedCommunitySubgroupProvisioningContext({ ...provisioning, created }),
          new TransportCommunityLinkPreconditionError(
            created.chatId,
            input.parentCommunityWid,
            reconciliation.preconditionReason,
            reconciliation.message
          )
        );
      }
      return { created: reconciliation.created };
    },

    async completeManagedCommunitySubgroup(input) {
      const chatId = input.chatId.trim();
      const title = input.title.trim();
      if (!chatId) {
        throw new Error('Existing subgroup chat ID is required.');
      }
      if (!title) {
        throw new Error('Subgroup title is required.');
      }
      await authoritativeRequiredCreatorEvidence(deps.identityAddresses, input.requiredCreator);
      const participantWids = uniqueStrings(input.participantWids);
      return completeManagedCommunitySubgroup(deps, {
        scopeId: input.scopeId,
        parentCommunityWid: input.parentCommunityWid,
        created: existingCreatedGroup(
          chatId,
          title,
          participantWids,
          input.participants,
          input.requiredCreator
        ),
        participantWids,
        creationPolicy: input.creationPolicy,
        attendeeMode: 'allow_invited',
        reconcileParentCommunityPolicy: () => reconcileParentCommunityPolicy(
          input.parentCommunityWid,
          input.creationPolicy
        )
      });
    },

    async configureManagedCommunitySubgroup(input) {
      const chatId = input.chatId.trim();
      const title = input.title.trim();
      if (!chatId) {
        throw new Error('Existing subgroup chat ID is required.');
      }
      if (!title) {
        throw new Error('Subgroup title is required.');
      }
      await authoritativeRequiredCreatorEvidence(deps.identityAddresses, input.requiredCreator);
      const created = existingCreatedGroup(
        chatId,
        title,
        [],
        input.participants,
        input.requiredCreator
      );
      await configureManagedCommunitySubgroup(deps, {
        scopeId: input.scopeId,
        parentCommunityWid: input.parentCommunityWid,
        created,
        creationPolicy: input.creationPolicy,
        ...(input.description ? { description: input.description } : {})
      });
      return { created };
    },

    async registerManagedGroup(input) {
      await deps.groups.syncGroupCommunityMetadata(input.chatId, deps.transport, input.displayName);
      await deps.groups.attach(input.scopeId, input.chatId, input.displayName);
    },

    async detachManagedGroup(input) {
      await deps.groups.detach(input.scopeId, input.chatId);
      await deps.groups.markLeft(input.chatId);
    },

    removeParticipant(chatId, participantWid) {
      return deps.transport.removeParticipant(chatId, participantWid);
    },

    leaveGroup(chatId) {
      return deps.transport.leaveGroup(chatId);
    },

    async dismantleManagedGroup(input) {
      const lifecycle = await dismantleManagedGroupWithArchiveReplay({
        config: deps.config,
        runtimeConfig: deps.runtimeConfig,
        chatArchive: deps.chatArchive,
        groups: deps.groups,
        transport: deps.transport,
        identityAddresses: deps.identityAddresses,
        scopeId: input.scopeId,
        chatId: input.chatId
      });
      const managementMarkedLeft = lifecycle.managementMarkedLeft ?? false;
      return {
        chatId: input.chatId,
        alreadyAbsent: lifecycle.alreadyAbsent,
        removedWids: lifecycle.removedParticipantWids,
        failedRemovals: lifecycle.failedParticipantRemovals.map((failure) => ({
          wid: failure.wid,
          reason: failure.message
        })),
        archiveReplay: lifecycle.archiveReplay,
        steps: lifecycle.steps,
        ...(lifecycle.linkedParentChatId ? { linkedParentChatId: lifecycle.linkedParentChatId } : {}),
        communityUnlinked: lifecycle.communityUnlinked,
        ...(lifecycle.communityUnlinkFailed ? { communityUnlinkFailed: lifecycle.communityUnlinkFailed } : {}),
        left: lifecycle.left,
        ...(lifecycle.leaveFailed ? { leaveFailed: lifecycle.leaveFailed } : {}),
        chatDeleted: lifecycle.chatDeleted,
        ...(lifecycle.chatDeleteFailed ? { chatDeleteFailed: lifecycle.chatDeleteFailed } : {}),
        ...(lifecycle.communityDeactivated !== undefined ? { communityDeactivated: lifecycle.communityDeactivated } : {}),
        ...(lifecycle.communityDeactivateFailed ? { communityDeactivateFailed: lifecycle.communityDeactivateFailed } : {}),
        managementMarkedLeft,
        ...(lifecycle.managementMarkLeftFailed ? { managementMarkLeftFailed: lifecycle.managementMarkLeftFailed } : {}),
      };
    }
  };
}

interface ManagedCommunitySubgroupProvisioningRunInput {
  scopeId: string;
  parentCommunityWid: string;
  created: ManagedCommunitySubgroup;
  participantWids?: string[] | undefined;
  description?: string | undefined;
  creationPolicy: ManagedCommunitySubgroupCreationPolicy;
  attendeeMode: 'require_present' | 'allow_invited';
  reconcileParentCommunityPolicy: () => Promise<void>;
}

interface ManagedCommunitySubgroupConfigurationRunInput {
  scopeId: string;
  parentCommunityWid: string;
  created: ManagedCommunitySubgroup;
  description?: string | undefined;
  creationPolicy: ManagedCommunitySubgroupCreationPolicy;
}

async function configureManagedCommunitySubgroup(
  deps: PluginCommunityOperationsDeps,
  input: ManagedCommunitySubgroupConfigurationRunInput
): Promise<void> {
  const provisioning: ManagedCommunitySubgroupProvisioningContext = {
    scopeId: input.scopeId,
    parentCommunityWid: input.parentCommunityWid,
    created: input.created,
    standaloneRegistered: true,
    attendeesReconciled: false,
    communityLinkConfirmed: false,
    linkedChildRegistered: false
  };
  const policy = input.creationPolicy;
  const description = input.description?.trim();
  await createPostCreateSubgroupStage(
    'reconcile_settings',
    provisioning,
    () => deps.transport.reconcileGroupSettings(
      input.created.chatId,
      {
        ...(description ? { description } : {}),
        disappearingMessagesSeconds: disappearingMessagesSeconds(policy.disappearingMessages),
        infoAdminsOnly: policy.infoEditPermission === 'admins_only',
        messagesAdminsOnly: policy.sendMessagesPermission === 'admins_only',
        addMembersAdminsOnly: policy.memberAddPermission === 'admins_only',
        membershipApproval: policy.joinApproval
      }
    )
  );
  await applyHistorySharePermission(deps.transport, input.created.chatId, policy.historySharePermission);
}

async function applyHistorySharePermission(
  transport: TransportAdapter,
  chatId: string,
  permission: ManagedCommunitySubgroupCreationPolicy['historySharePermission']
): Promise<void> {
  if (permission !== 'all_members' && permission !== 'admins_only') {
    return;
  }
  try {
    await transport.setGroupHistoryShareMode(
      chatId,
      permission === 'admins_only' ? 'admin_share' : 'all_member_share'
    );
  } catch {
    // Who may share history is a group permission. A failure must not block subgroup creation.
    // It also does not change WhatsApp's history-sender rollout flag.
  }
}

async function completeManagedCommunitySubgroup(
  deps: PluginCommunityOperationsDeps,
  input: ManagedCommunitySubgroupProvisioningRunInput
): Promise<ManagedCommunitySubgroupProvisioningResult> {
  const runStage = async <T>(stage: string, run: () => Promise<T>): Promise<T> => {
    const startedAt = Date.now();
    const record = async (status: 'started' | 'completed' | 'failed', error?: unknown) => {
      await createAuditRow(deps.db, {
        scopeId: input.scopeId,
        action: `community_subgroup.complete.${status}`,
        targetJson: { chatId: input.created.chatId, parentCommunityWid: input.parentCommunityWid },
        metadataJson: {
          stage,
          durationMs: Date.now() - startedAt,
          ...(error ? { reason: error instanceof Error ? error.message : String(error) } : {})
        }
      });
    };
    // Persist the entry fence before an external effect. A crash then leaves
    // the exact last attempted stage visible to the operator and readback path.
    await record('started');
    try {
      const result = await run();
      await record('completed');
      return result;
    } catch (error) {
      await record('failed', error).catch(() => undefined);
      throw error;
    }
  };
  let created = input.created;
  let provisioning: ManagedCommunitySubgroupProvisioningContext = {
    scopeId: input.scopeId,
    parentCommunityWid: input.parentCommunityWid,
    created,
    standaloneRegistered: false,
    attendeesReconciled: false,
    communityLinkConfirmed: false,
    linkedChildRegistered: false
  };
  await runStage('register_standalone', () => createPostCreateSubgroupStage(
    'register_standalone',
    provisioning,
    () => deps.groups.attach(input.scopeId, created.chatId, created.title)
  ));
  provisioning = {
    ...provisioning,
    standaloneRegistered: true
  };

  let creatorReconciliation;
  try {
    creatorReconciliation = await runStage('reconcile_creator', () => verifyRequiredCommunitySubgroupCreator(
      deps.transport,
      deps.identityAddresses,
      created
    ));
  } catch (error) {
    throw new ManagedCommunitySubgroupProvisioningError(
      'reconcile_creator',
      snapshotManagedCommunitySubgroupProvisioningContext(provisioning),
      error
    );
  }
  created = creatorReconciliation.created;
  provisioning = { ...provisioning, created };
  if (creatorReconciliation.status === 'blocked') {
    await noticeRequiredCreator(deps, input.scopeId, created, creatorReconciliation.preconditionReason);
    const cause = new TransportCommunityLinkPreconditionError(
      created.chatId,
      input.parentCommunityWid,
      creatorReconciliation.preconditionReason,
      creatorReconciliation.message
    );
    throw new ManagedCommunitySubgroupProvisioningError(
      'reconcile_creator',
      snapshotManagedCommunitySubgroupProvisioningContext(provisioning),
      cause
    );
  }

  const creatorEvidence = await runStage('resolve_creator_evidence', () => authoritativeRequiredCreatorEvidence(
    deps.identityAddresses,
    created.requiredCreator
  ));
  await runStage('link_parent_verify', () => createPostCreateSubgroupStage(
    'link_parent',
    provisioning,
    () => deps.transport.linkCommunityGroup(
      created.chatId,
      input.parentCommunityWid,
      [creatorEvidence],
      [],
      { mutationPolicy: 'verify_only' }
    )
  ));
  provisioning = {
    ...provisioning,
    created,
    communityLinkConfirmed: true
  };

  const participantResolution = await runStage('resolve_attendees', () => bestEffortGroupCreateParticipantTargets(
    deps.identityAddresses,
    input.participantWids ?? []
  ));
  const attendeeTargets = participantResolution.targets.filter(
    (target) => target.identityId !== created.requiredCreator.identityId
  );
  const attendeeResult = await runStage('reconcile_attendees', () => ensureSubgroupAttendees(
    deps.transport,
    deps.identityAddresses,
    created.chatId,
    attendeeTargets,
    input.attendeeMode === 'allow_invited',
    created.participants
  ));
  created = withReconciledCreatedGroupParticipants(created, attendeeResult);
  created = {
    ...created,
    participants: {
      ...created.participants,
      ...participantResolution.failures
    }
  };
  provisioning = {
    ...provisioning,
    created,
    attendeesReconciled: true
  };

  await runStage('register_linked_child', () => createPostCreateSubgroupStage(
    'register_linked_child',
    provisioning,
    () => deps.groups.registerLinkedCommunityChild({
      childChatId: created.chatId,
      parentCommunityChatId: input.parentCommunityWid,
      displayName: created.title,
      scopeId: input.scopeId,
      metadataSource: 'plugin.communitySubgroup.complete',
      transport: deps.transport
    })
  ));
  provisioning = {
    ...provisioning,
    linkedChildRegistered: true
  };

  const participantCount = await runStage('sync_group_members', () => deps.groups.syncCurrentGroupMembers(created.chatId, deps.transport).catch(() => undefined));
  await runStage('reconcile_parent_policy', () => createPostCreateSubgroupStage(
    'reconcile_parent_policy',
    provisioning,
    input.reconcileParentCommunityPolicy
  ));
  return {
    created,
    ...(participantCount !== undefined ? { participantCount } : {})
  };
}

interface IncompleteCommunitySubgroupCheckpointInput {
  scopeId: string;
  parentCommunityWid: string;
  created: CreatedCommunitySubgroupCandidate;
  cause: unknown;
}

async function checkpointIncompleteCommunitySubgroupCandidate(
  deps: PluginCommunityOperationsDeps,
  input: IncompleteCommunitySubgroupCheckpointInput
): Promise<never> {
  const created = input.created;
  let provisioning: ManagedCommunitySubgroupProvisioningContext = {
    scopeId: input.scopeId,
    parentCommunityWid: input.parentCommunityWid,
    created,
    standaloneRegistered: false,
    attendeesReconciled: false,
    communityLinkConfirmed: false,
    linkedChildRegistered: false
  };
  await createPostCreateSubgroupStage(
    'register_standalone',
    provisioning,
    () => deps.groups.attach(input.scopeId, created.chatId, created.title)
  );
  provisioning = {
    ...provisioning,
    standaloneRegistered: true
  };
  throw new ManagedCommunitySubgroupProvisioningError(
    'create_candidate',
    snapshotManagedCommunitySubgroupProvisioningContext(provisioning),
    input.cause
  );
}

function existingCreatedGroup(
  chatId: string,
  title: string,
  participantWids: string[],
  persistedParticipants: CreatedGroup['participants'] | undefined,
  requiredCreator: RequiredCreatorBinding
): ManagedCommunitySubgroup {
  return {
    chatId,
    title,
    requiredCreator,
    participants: {
      ...Object.fromEntries(participantWids.map((participantWid) => [
        participantWid,
        {
          isGroupCreator: false,
          isInviteV4Sent: false
        }
      ])),
      ...(persistedParticipants ?? {})
    }
  };
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort();
}

function requiredCreatorBindingFromEvidence(
  evidence: GroupParticipantIdentityEvidence
): RequiredCreatorBinding {
  return {
    identityId: evidence.identityId,
    participantWid: evidence.targets.phoneNumberJid,
    evidenceDigest: evidence.evidenceDigest
  };
}

/**
 * Hydration may replace a persisted Web PN key (`@c.us`) or stale provider
 * alias with the current, evidence-bound phone-number JID. The creator outcome must
 * follow that authoritative binding; participant-map keys are never used to
 * infer identity.
 */
function rekeyPersistedRequiredCreatorOutcome(
  persistedParticipants: CreatedGroup['participants'] | undefined,
  persistedReference: PersistedRequiredCreatorReference,
  currentBinding: RequiredCreatorBinding
): CreatedGroup['participants'] | undefined {
  if (!persistedParticipants) {
    return undefined;
  }
  const participants: CreatedGroup['participants'] = {};
  const persistedKey = persistedReference.participantWid.trim();
  const currentKey = currentBinding.participantWid;
  const persistedOutcome = persistedParticipants[persistedKey];
  const currentOutcome = persistedParticipants[currentKey];

  for (const [participantWid, outcome] of Object.entries(persistedParticipants)) {
    if (participantWid === persistedKey || participantWid === currentKey) {
      continue;
    }
    if (outcome.requiredCreatorMembershipStatus === undefined) {
      participants[participantWid] = outcome;
      continue;
    }
    const { requiredCreatorMembershipStatus: _requiredCreatorStatus, ...ordinaryOutcome } = outcome;
    participants[participantWid] = ordinaryOutcome;
  }

  const creatorOutcome = persistedKey === currentKey
    ? currentOutcome
    : persistedOutcome
      ? { ...currentOutcome, ...persistedOutcome }
      : currentOutcome;
  if (creatorOutcome) {
    participants[currentKey] = creatorOutcome;
  }
  return participants;
}

function assertRequiredCreatorBinding(
  actual: RequiredCreatorBinding,
  expected: RequiredCreatorBinding
): void {
  if (
    actual.identityId !== expected.identityId
    || actual.participantWid !== expected.participantWid
    || actual.evidenceDigest !== expected.evidenceDigest
  ) {
    throw new Error(
      `Community subgroup candidate returned a conflicting required creator binding for identity ${expected.identityId}.`
    );
  }
}

async function authoritativeRequiredCreatorEvidence(
  identityAddresses: Pick<
    IdentityAddressService,
    'resolveGroupParticipantEvidenceByIdentityId' | 'correlateGroupParticipantEvidence'
  >,
  binding: PersistedRequiredCreatorReference
): Promise<GroupParticipantIdentityEvidence> {
  const identityId = requireExactValue(binding.identityId, 'Required creator identity ID');
  const participantWid = requireExactValue(binding.participantWid, 'Required creator participant WID');
  if (binding.evidenceDigest !== undefined && !/^[a-f0-9]{64}$/.test(binding.evidenceDigest)) {
    throw new Error('Required creator evidence digest must be an exact SHA-256 digest.');
  }
  const evidence = await identityAddresses.resolveGroupParticipantEvidenceByIdentityId(identityId);
  const matched = identityAddresses.correlateGroupParticipantEvidence(
    [evidence],
    { jid: participantWid }
  );
  if (matched.identityId !== identityId) {
    throw new Error(`Required creator participant evidence resolved to conflicting identity ${matched.identityId}.`);
  }
  return evidence;
}

function sameStringSet(left: string[], right: string[]): boolean {
  const normalizedLeft = uniqueStrings(left);
  const normalizedRight = uniqueStrings(right);
  return normalizedLeft.length === normalizedRight.length &&
    normalizedLeft.every((value, index) => value === normalizedRight[index]);
}

async function groupCreateParticipantWids(
  identityAddresses: Pick<IdentityAddressService, 'resolveStableIdentity'>,
  participantWids: string[]
): Promise<string[]> {
  return uniqueStrings((await groupCreateParticipantTargets(identityAddresses, participantWids)).map((target) => target.createWid));
}

interface GroupCreateParticipantTarget {
  identityId: string;
  sourceWid: string;
  createWid: string;
}

async function groupCreateParticipantTargets(
  identityAddresses: Pick<IdentityAddressService, 'resolveStableIdentity'>,
  participantWids: string[]
): Promise<GroupCreateParticipantTarget[]> {
  const requestedWids = uniqueStrings(participantWids);
  if (requestedWids.length === 0) {
    return [];
  }
  const resolved = await Promise.all(requestedWids.map(async (wid) => {
    const identity = await identityAddresses.resolveStableIdentity(wid);
    return {
      identityId: identity.identityId,
      sourceWid: wid,
      createWid: identity.deliveryChatId
    };
  }));
  const byIdentityId = new Map<string, GroupCreateParticipantTarget>();
  for (const target of resolved) {
    if (!byIdentityId.has(target.identityId)) {
      byIdentityId.set(target.identityId, target);
    }
  }
  return [...byIdentityId.values()];
}

async function bestEffortGroupCreateParticipantTargets(
  identityAddresses: Pick<IdentityAddressService, 'resolveStableIdentity'>,
  participantWids: string[]
): Promise<{
  targets: GroupCreateParticipantTarget[];
  failures: CreatedGroup['participants'];
}> {
  const targets: GroupCreateParticipantTarget[] = [];
  const failures: CreatedGroup['participants'] = {};
  for (const sourceWid of uniqueStrings(participantWids)) {
    try {
      const identity = await identityAddresses.resolveStableIdentity(sourceWid);
      targets.push({
        identityId: identity.identityId,
        sourceWid,
        createWid: identity.deliveryChatId
      });
    } catch (error) {
      failures[sourceWid] = failedParticipantResult(
        new Error(`Authoritative identity resolution failed: ${errorMessage(error)}`)
      );
    }
  }
  const targetsByIdentityId = new Map<string, GroupCreateParticipantTarget>();
  for (const target of targets) {
    if (!targetsByIdentityId.has(target.identityId)) {
      targetsByIdentityId.set(target.identityId, target);
    }
  }
  return {
    targets: [...targetsByIdentityId.values()],
    failures
  };
}

async function ensureSubgroupAttendees(
  transport: Pick<TransportAdapter, 'addParticipant' | 'getGroupParticipants'>,
  identityAddresses: Pick<IdentityAddressService, 'resolveStableIdentity'>,
  chatId: string,
  targets: GroupCreateParticipantTarget[],
  allowInvited = false,
  persistedParticipants: CreatedGroup['participants'] = {}
): Promise<SubgroupAttendeeReconciliation> {
  const initial = await waitForSubgroupAttendees(
    transport,
    identityAddresses,
    chatId,
    targets,
    1,
    500
  ).catch(() => emptySubgroupAttendeeVerification(targets));
  if (initial.missing.length === 0) {
    return {
      matchedWids: initial.matchedWids,
      presentTargets: initial.matchedTargets,
      outcomes: []
    };
  }

  const outcomes: SubgroupAttendeeOutcome[] = [];
  const targetsRequiringPresence: GroupCreateParticipantTarget[] = [];
  for (const target of initial.missing) {
    const persistedInvite = allowInvited
      ? await persistedInvitationOutcome(identityAddresses, persistedParticipants, target)
      : undefined;
    if (persistedInvite) {
      outcomes.push({
        target,
        participant: persistedInvite
      });
      continue;
    }

    let addResult: AddParticipantResult;
    try {
      addResult = normalizedAddParticipantResult(
        target.createWid,
        await transport.addParticipant(chatId, target.createWid)
      );
    } catch (error) {
      outcomes.push({
        target,
        participant: failedParticipantResult(error)
      });
      continue;
    }
    outcomes.push({
      target,
      participant: createdParticipantResultFromAdd(addResult)
    });
    if (!allowInvited || addResult.status !== 'invited') {
      targetsRequiringPresence.push(target);
    }
  }

  const final = targetsRequiringPresence.length > 0
    ? await waitForSubgroupAttendees(
        transport,
        identityAddresses,
        chatId,
        targetsRequiringPresence,
        6,
        500
      ).catch(() => emptySubgroupAttendeeVerification(targetsRequiringPresence))
    : emptySubgroupAttendeeVerification([]);
  if (final.missing.length > 0) {
    for (const target of final.missing) {
      const existing = outcomes.find((outcome) => outcome.target.identityId === target.identityId);
      outcomes.push({
        target,
        participant: {
          ...(existing?.participant.statusCode !== undefined
            ? { statusCode: existing.participant.statusCode }
            : {}),
          message: 'Participant add was submitted but membership readback did not confirm presence.',
          isGroupCreator: false,
          isInviteV4Sent: existing?.participant.isInviteV4Sent ?? false
        }
      });
    }
  }
  return {
    matchedWids: uniqueStrings([...initial.matchedWids, ...final.matchedWids]),
    presentTargets: [...initial.matchedTargets, ...final.matchedTargets],
    outcomes
  };
}

async function waitForSubgroupAttendees(
  transport: Pick<TransportAdapter, 'getGroupParticipants'>,
  identityAddresses: Pick<IdentityAddressService, 'resolveStableIdentity'>,
  chatId: string,
  targets: GroupCreateParticipantTarget[],
  attempts: number,
  delayMs: number
): Promise<SubgroupAttendeeVerification> {
  let verification: SubgroupAttendeeVerification = {
    matchedWids: [],
    matchedTargets: [],
    missing: targets
  };
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) {
      await sleep(delayMs);
    }
    const participantWids = (await transport.getGroupParticipants(chatId)).map((participant) => participant.wid);
    verification = await verifySubgroupAttendees(identityAddresses, participantWids, targets);
    if (verification.missing.length === 0) {
      return verification;
    }
  }
  return verification;
}

interface SubgroupAttendeeVerification {
  matchedWids: string[];
  matchedTargets: GroupCreateParticipantTarget[];
  missing: GroupCreateParticipantTarget[];
}

function emptySubgroupAttendeeVerification(
  missing: GroupCreateParticipantTarget[]
): SubgroupAttendeeVerification {
  return { matchedWids: [], matchedTargets: [], missing };
}

async function verifySubgroupAttendees(
  identityAddresses: Pick<IdentityAddressService, 'resolveStableIdentity'>,
  participantWids: string[],
  targets: GroupCreateParticipantTarget[]
): Promise<SubgroupAttendeeVerification> {
  const currentByIdentityId = new Map<string, string>();
  for (const participantWid of uniqueStrings(participantWids)) {
    const identity = await identityAddresses.resolveStableIdentity(participantWid);
    if (!currentByIdentityId.has(identity.identityId)) {
      currentByIdentityId.set(identity.identityId, participantWid);
    }
  }
  const matchedWids: string[] = [];
  const matchedTargets: GroupCreateParticipantTarget[] = [];
  const missing: GroupCreateParticipantTarget[] = [];
  for (const target of targets) {
    const matchedWid = currentByIdentityId.get(target.identityId);
    if (matchedWid) {
      matchedWids.push(matchedWid);
      matchedTargets.push(target);
    } else {
      missing.push(target);
    }
  }
  return {
    matchedWids: uniqueStrings(matchedWids),
    matchedTargets,
    missing
  };
}

interface SubgroupAttendeeOutcome {
  target: GroupCreateParticipantTarget;
  participant: CreatedGroupParticipantResult;
}

interface SubgroupAttendeeReconciliation {
  matchedWids: string[];
  presentTargets: GroupCreateParticipantTarget[];
  outcomes: SubgroupAttendeeOutcome[];
}

function withReconciledCreatedGroupParticipants<T extends CreatedGroup>(
  created: T,
  reconciliation: SubgroupAttendeeReconciliation
): T {
  const participants = { ...created.participants };
  for (const participantWid of reconciliation.matchedWids) {
    participants[participantWid] = presentParticipantResult(participants[participantWid]);
  }
  for (const target of reconciliation.presentTargets) {
    participants[target.sourceWid] = presentParticipantResult(participants[target.sourceWid]);
  }
  for (const outcome of reconciliation.outcomes) {
    const current = participants[outcome.target.sourceWid];
    participants[outcome.target.sourceWid] = {
      ...outcome.participant,
      isGroupCreator: current?.isGroupCreator ?? outcome.participant.isGroupCreator
    };
  }
  return {
    ...created,
    participants
  } as T;
}

function presentParticipantResult(
  current: CreatedGroupParticipantResult | undefined
): CreatedGroupParticipantResult {
  return {
    statusCode: 200,
    ...(!current?.isInviteV4Sent && current?.message ? { message: current.message } : {}),
    isGroupCreator: current?.isGroupCreator ?? false,
    isInviteV4Sent: false
  };
}

function normalizedAddParticipantResult(
  participantWid: string,
  result: AddParticipantResult | undefined
): AddParticipantResult {
  return result ?? {
    participantWid,
    status: 'added',
    statusCode: 200,
    isInviteV4Sent: false
  };
}

function createdParticipantResultFromAdd(
  result: AddParticipantResult
): CreatedGroupParticipantResult {
  return {
    ...(result.statusCode !== undefined ? { statusCode: result.statusCode } : {}),
    ...(result.message ? { message: result.message } : {}),
    isGroupCreator: false,
    isInviteV4Sent: result.isInviteV4Sent
  };
}

function failedParticipantResult(error: unknown): CreatedGroupParticipantResult {
  return {
    message: `Participant add/invite failed: ${errorMessage(error)}`,
    isGroupCreator: false,
    isInviteV4Sent: false
  };
}

async function persistedInvitationOutcome(
  identityAddresses: Pick<IdentityAddressService, 'resolveStableIdentity'>,
  participants: CreatedGroup['participants'],
  target: GroupCreateParticipantTarget
): Promise<CreatedGroupParticipantResult | undefined> {
  for (const [participantWid, participant] of Object.entries(participants)) {
    if (!participant?.isInviteV4Sent) {
      continue;
    }
    try {
      const identity = await identityAddresses.resolveStableIdentity(participantWid);
      if (identity.identityId === target.identityId) {
        return participant;
      }
    } catch {
      // A stale persisted invite key is attendee evidence for link
      // verification, but it must never become a post-link provisioning gate.
    }
  }
  return undefined;
}

async function bestEffortParentCommunityPolicyMutation(mutation: () => Promise<void>): Promise<boolean> {
  try {
    await mutation();
    return true;
  } catch {
    // Parent community permission updates are policy sync, not a precondition for creating the event group.
    return false;
  }
}

function parentCommunityPolicyReconciler(
  transport: Pick<
    TransportAdapter,
    'setCommunityGroupCreateEveryoneAllowed' | 'setCommunityMemberAddEveryoneAllowed'
  >
): (parentCommunityWid: string, policy: ManagedCommunitySubgroupCreationPolicy) => Promise<void> {
  interface ParentPolicyState {
    tail: Promise<void>;
    groupCreateEveryoneAllowed?: boolean | undefined;
    memberAddEveryoneAllowed?: boolean | undefined;
  }

  const states = new Map<string, ParentPolicyState>();
  return async (parentCommunityWid, policy) => {
    const requestedGroupCreateEveryoneAllowed = policy.parentGroupCreatePermission === 'everyone';
    const requestedMemberAddEveryoneAllowed = policy.parentMemberAddPermission === 'everyone';
    const state = states.get(parentCommunityWid) ?? {
      tail: Promise.resolve()
    };
    states.set(parentCommunityWid, state);

    const task = state.tail.then(async () => {
      if (state.groupCreateEveryoneAllowed !== requestedGroupCreateEveryoneAllowed) {
        const applied = await bestEffortParentCommunityPolicyMutation(() =>
          transport.setCommunityGroupCreateEveryoneAllowed(
            parentCommunityWid,
            requestedGroupCreateEveryoneAllowed
          )
        );
        if (applied) {
          state.groupCreateEveryoneAllowed = requestedGroupCreateEveryoneAllowed;
        }
      }
      if (state.memberAddEveryoneAllowed !== requestedMemberAddEveryoneAllowed) {
        const applied = await bestEffortParentCommunityPolicyMutation(() =>
          transport.setCommunityMemberAddEveryoneAllowed(
            parentCommunityWid,
            requestedMemberAddEveryoneAllowed
          )
        );
        if (applied) {
          state.memberAddEveryoneAllowed = requestedMemberAddEveryoneAllowed;
        }
      }
    });
    state.tail = task;
    await task;
  };
}

async function createPostCreateSubgroupStage<T>(
  stage: ManagedCommunitySubgroupProvisioningStage,
  provisioning: ManagedCommunitySubgroupProvisioningContext,
  run: () => Promise<T>
): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw new ManagedCommunitySubgroupProvisioningError(
      stage,
      snapshotManagedCommunitySubgroupProvisioningContext(provisioning),
      error
    );
  }
}

function snapshotManagedCommunitySubgroupProvisioningContext(
  provisioning: ManagedCommunitySubgroupProvisioningContext
): ManagedCommunitySubgroupProvisioningContext {
  return {
    ...provisioning,
    created: {
      ...provisioning.created,
      participants: { ...provisioning.created.participants }
    }
  };
}

function requireExactValue(value: string, label: string): string {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) {
    throw new Error(`${label} must be an exact non-empty value.`);
  }
  return value;
}

function requireExactGroupJid(value: string, label: string): string {
  const jid = requireExactValue(value, label);
  const parts = jid.split('@');
  if (
    parts.length !== 2
    || !parts[0]
    || parts[0].includes(':')
    || parts[1] !== 'g.us'
    || /\s/.test(jid)
  ) {
    throw new Error(`${label} must be an exact non-device WhatsApp group JID.`);
  }
  return jid;
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function managedCommunitySubgroupProvisioningStageLabel(
  stage: ManagedCommunitySubgroupProvisioningStage
): string {
  switch (stage) {
    case 'create_candidate':
      return 'creating the atomically linked subgroup candidate';
    case 'register_standalone':
      return 'registering the subgroup candidate in managed scope';
    case 'reconcile_creator':
      return 'reconciling the required subgroup creator';
    case 'reconcile_attendees':
      return 'reconciling subgroup attendees';
    case 'link_parent':
      return 'verifying the subgroup parent community';
    case 'register_linked_child':
      return 'registering linked community child';
    case 'reconcile_settings':
      return 'reconciling subgroup settings';
    case 'reconcile_parent_policy':
      return 'reconciling parent community policy';
  }
}

function disappearingMessagesSeconds(value: ManagedCommunitySubgroupCreationPolicy['disappearingMessages']): number {
  switch (value) {
    case '24h':
      return 86_400;
    case '7d':
      return 604_800;
    case '90d':
      return 7_776_000;
    case 'off':
      return 0;
  }
}
