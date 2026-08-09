import { setTimeout as sleep } from 'node:timers/promises';
import type { PrismaClient } from '@prisma/client';
import { EnrollmentStatus } from '@prisma/client';
import type { ChatArchivePolicy, ChatArchiveReplayResult, ChatArchiveService } from '../../chatArchive';
import type { RuntimeConfigService } from '../../config/configModel';
import type { AppConfig } from '../../config/runtimeConfig';
import { dismantleManagedGroupWithArchiveReplay } from '../../governance/groups/groupDismantleRunner';
import type { DismantleManagedGroupResult } from '../../governance/groups/groupLifecycle';
import type { GroupManager } from '../../governance/groups/groupManager';
import type {
  AddParticipantResult,
  CreatedCommunitySubgroup,
  CreatedGroup,
  CreatedGroupParticipantResult,
  TransportAdapter
} from '../../transport/transportTypes';
import {
  isTransportCommunitySubgroupCreationError,
  isTransportCommunitySubgroupPreCreateError,
  type TransportCommunitySubgroupPreCreateCertainty,
  type TransportCommunitySubgroupPreCreateDetails
} from '../../transport/transportErrors';
import type { IdentityAddressService } from '../../identity/identityAddressService';

export interface PluginCommunityOperationsDeps {
  db: PrismaClient;
  whatsAppAccountId: string;
  runtimeBindingId?: string | undefined;
  config: AppConfig;
  runtimeConfig: RuntimeConfigService;
  groups: GroupManager;
  transport: TransportAdapter;
  identityAddresses: Pick<IdentityAddressService, 'resolveStableIdentity'>;
  chatArchive: ChatArchiveService;
}

export interface ManagedCommunitySubgroupProvisioningResult {
  created: CreatedGroup;
  participantCount?: number | undefined;
}

export interface ResumeManagedCommunitySubgroupInput {
  scopeId: string;
  chatId: string;
  title: string;
  description?: string | undefined;
  participantWids: string[];
  participants?: CreatedGroup['participants'] | undefined;
  parentCommunityWid: string;
  creationPolicy: ManagedCommunitySubgroupCreationPolicy;
}

export type ManagedCommunitySubgroupProvisioningStage =
  | 'verify_linked_result'
  | 'register_standalone'
  | 'verify_attendees'
  | 'link_parent'
  | 'register_linked_child'
  | 'set_description'
  | 'set_disappearing_messages'
  | 'set_info_permission'
  | 'set_message_permission'
  | 'set_member_add_permission'
  | 'set_membership_approval'
  | 'reconcile_parent_policy';

export interface ManagedCommunitySubgroupProvisioningContext {
  scopeId: string;
  parentCommunityWid: string;
  created: CreatedGroup;
  standaloneRegistered: boolean;
  attendeesVerified: boolean;
  communityLinkConfirmed: boolean;
  linkedChildRegistered: boolean;
}

export interface ManagedCommunitySubgroupPreCreateContext {
  scopeId: string;
  parentCommunityWid: string;
  title: string;
  participantWids: string[];
  providerId: string;
  certainty: TransportCommunitySubgroupPreCreateCertainty;
  details: TransportCommunitySubgroupPreCreateDetails;
}

export interface CommunitySuggestionTargetInput {
  scopeId: string;
  communityJid?: string | undefined;
}

export interface CommunitySuggestionTarget {
  communityJid: string;
  joinedSubgroupHintJid: string;
}

export class ManagedCommunitySubgroupProvisioningError extends Error {
  readonly code = 'managed_community_subgroup_provisioning_failed';

  constructor(
    readonly stage: ManagedCommunitySubgroupProvisioningStage,
    readonly provisioning: ManagedCommunitySubgroupProvisioningContext,
    cause: unknown
  ) {
    super(
      `Managed community subgroup failed while ${managedCommunitySubgroupProvisioningStageLabel(stage)}: ${errorMessage(cause)}`,
      { cause }
    );
    this.name = 'ManagedCommunitySubgroupProvisioningError';
  }

  get created(): CreatedGroup {
    return this.provisioning.created;
  }
}

export class ManagedCommunitySubgroupPreCreateError extends Error {
  readonly code = 'managed_community_subgroup_pre_create_failed';
  readonly stage = 'create_standalone' as const;

  constructor(
    readonly provisioning: ManagedCommunitySubgroupPreCreateContext,
    cause: unknown
  ) {
    super(
      `Managed community subgroup failed before creating a standalone group: ${errorMessage(cause)}`,
      { cause }
    );
    this.name = 'ManagedCommunitySubgroupPreCreateError';
  }

  get retryableWithoutCheckpoint(): boolean {
    return this.provisioning.certainty === 'not_created';
  }
}

export function isManagedCommunitySubgroupProvisioningError(
  error: unknown
): error is ManagedCommunitySubgroupProvisioningError {
  return error instanceof ManagedCommunitySubgroupProvisioningError;
}

export function isManagedCommunitySubgroupPreCreateError(
  error: unknown
): error is ManagedCommunitySubgroupPreCreateError {
  return error instanceof ManagedCommunitySubgroupPreCreateError;
}

export interface PluginCommunityOperations {
  communityGroupWidForScope(scopeId: string): Promise<string | undefined>;
  communityAnnouncementGroupWidForScope(scopeId: string): Promise<string | undefined>;
  resolveCommunitySuggestionTarget(input: CommunitySuggestionTargetInput): Promise<CommunitySuggestionTarget>;
  communityParentGroupWidForGroup(groupWid: string): Promise<string | undefined>;
  isCommunityChildGroup(groupWid: string): Promise<boolean>;
  ensureChatArchivePolicyForScope(scopeId: string): Promise<ChatArchivePolicy>;
  createManagedCommunitySubgroup(input: {
    scopeId: string;
    title: string;
    description?: string | undefined;
    participantWids: string[];
    parentCommunityWid: string;
    creationPolicy: ManagedCommunitySubgroupCreationPolicy;
  }): Promise<ManagedCommunitySubgroupProvisioningResult>;
  resumeManagedSubgroup(
    input: ResumeManagedCommunitySubgroupInput
  ): Promise<ManagedCommunitySubgroupProvisioningResult>;
  createGroup(input: {
    title: string;
    participantWids: string[];
    autoSendInviteV4?: boolean | undefined;
  }): Promise<CreatedGroup>;
  registerManagedGroup(input: {
    scopeId: string;
    chatId: string;
    displayName?: string | undefined;
  }): Promise<void>;
  detachManagedGroup(input: {
    scopeId: string;
    chatId: string;
  }): Promise<void>;
  removeParticipant(chatId: string, participantWid: string): Promise<void>;
  leaveGroup(chatId: string): Promise<void>;
  dismantleManagedGroup(input: {
    scopeId: string;
    chatId: string;
    reason?: string | undefined;
  }): Promise<{
    chatId: string;
    alreadyAbsent: boolean;
    removedWids: string[];
    failedRemovals: Array<{ wid: string; reason: string }>;
    archiveReplay: ChatArchiveReplayResult;
    steps: DismantleManagedGroupResult['steps'];
    linkedParentChatId?: string | undefined;
    communityUnlinked: boolean;
    communityUnlinkFailed?: string | undefined;
    left: boolean;
    leaveFailed?: string | undefined;
    chatDeleted: boolean;
    chatDeleteFailed?: string | undefined;
    communityDeactivated?: boolean | undefined;
    communityDeactivateFailed?: string | undefined;
    managementMarkedLeft: boolean;
    managementMarkLeftFailed?: string | undefined;
  }>;
}

export interface ManagedCommunitySubgroupCreationPolicy {
  autoSendInviteV4: boolean;
  infoEditPermission: 'all_members' | 'admins_only';
  sendMessagesPermission: 'all_members' | 'admins_only';
  memberAddPermission: 'all_members' | 'admins_only';
  joinApproval: boolean;
  disappearingMessages: 'off' | '24h' | '7d' | '90d';
  parentGroupCreatePermission: 'everyone' | 'community_admins';
  parentMemberAddPermission: 'everyone' | 'community_admins';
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
        communityPolicy: {
          is: {
            enabled: true
          }
        },
        scopes: {
          some: {
            scopeId,
            directlyAttached: true
          }
        }
      },
      select: { chatId: true }
    });
    return group?.chatId;
  };

  const resolveCommunitySuggestionTarget = async (
    input: CommunitySuggestionTargetInput
  ): Promise<CommunitySuggestionTarget> => {
    const scopeId = requireExactValue(input.scopeId, 'scopeId');
    const scope = await deps.db.scope.findFirst({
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
          communityPolicy: {
            is: {
              enabled: true
            }
          },
          scopes: {
            some: {
              scopeId,
              directlyAttached: true
            }
          }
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

  const ensureChatArchivePolicyForScope = async (scopeId: string): Promise<ChatArchivePolicy> => {
    const current = await deps.runtimeConfig.chatArchivePolicy(deps.config);
    const scopeIds = uniqueStrings([...(current.scopeIds ?? []), scopeId]);
    const next: ChatArchivePolicy = {
      ...current,
      scopeIds
    };
    return sameStringSet(current.scopeIds ?? [], scopeIds)
      ? current
      : deps.runtimeConfig.setChatArchivePolicy(next);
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

    ensureChatArchivePolicyForScope(scopeId) {
      return ensureChatArchivePolicyForScope(scopeId);
    },

    async createGroup(input) {
      const participantWids = await groupCreateParticipantWids(deps.identityAddresses, input.participantWids);
      return deps.transport.createGroup(input.title, participantWids, {
        ...(input.autoSendInviteV4 !== undefined ? { autoSendInviteV4: input.autoSendInviteV4 } : {}),
        isRestrict: true
      });
    },

    async createManagedCommunitySubgroup(input) {
      const title = input.title.trim();
      if (!title) {
        throw new Error('Subgroup title is required.');
      }
      const parentBotIsAdmin = await createSubgroupStage(
        'checking parent community admin capability',
        () => parentCommunityBotIsAdminForCreate(deps, input.parentCommunityWid)
      );
      if (!parentBotIsAdmin) {
        throw new Error('Bot must be a community admin before creating subgroups.');
      }

      const policy = input.creationPolicy;
      const participantTargets = await groupCreateParticipantTargets(deps.identityAddresses, input.participantWids);
      if (participantTargets.length === 0) {
        throw new Error('At least one subgroup participant is required.');
      }
      const participantWids = uniqueStrings(participantTargets.map((target) => target.createWid));
      let created: CreatedCommunitySubgroup;
      try {
        created = await deps.transport.createCommunitySubgroup(
          title,
          participantWids,
          input.parentCommunityWid
        );
      } catch (error) {
        if (isTransportCommunitySubgroupPreCreateError(error)) {
          throw new ManagedCommunitySubgroupPreCreateError({
            scopeId: input.scopeId,
            parentCommunityWid: input.parentCommunityWid,
            title,
            participantWids,
            providerId: error.providerId,
            certainty: error.certainty,
            details: error.details
          }, error);
        }
        if (isTransportCommunitySubgroupCreationError(error)) {
          return checkpointIncompleteCommunitySubgroup(deps, {
            scopeId: input.scopeId,
            parentCommunityWid: input.parentCommunityWid,
            created: error.created,
            participantTargets,
            cause: error
          });
        }
        throw new Error(`Failed while creating community subgroup: ${errorMessage(error)}`, { cause: error });
      }
      await createPostCreateSubgroupStage(
        'verify_linked_result',
        {
          scopeId: input.scopeId,
          parentCommunityWid: input.parentCommunityWid,
          created,
          standaloneRegistered: false,
          attendeesVerified: false,
          communityLinkConfirmed: false,
          linkedChildRegistered: false
        },
        async () => {
          if (created.parentCommunityJid !== input.parentCommunityWid || created.linkVerified !== true) {
            throw new Error(
              `Baileys returned an invalid community subgroup result for ${created.chatId}: ` +
              `expected verified parent ${input.parentCommunityWid}.`
            );
          }
        }
      );
      if (!created.title.trim()) {
        created = { ...created, title };
      }
      return provisionManagedCommunitySubgroup(deps, {
        scopeId: input.scopeId,
        parentCommunityWid: input.parentCommunityWid,
        created,
        participantTargets,
        creationPolicy: policy,
        ...(input.description ? { description: input.description } : {}),
        linkMode: 'verified_create',
        attendeeMode: 'allow_invited',
        reconcileParentCommunityPolicy: () => reconcileParentCommunityPolicy(
          input.parentCommunityWid,
          policy
        )
      });
    },

    async resumeManagedSubgroup(input) {
      const chatId = input.chatId.trim();
      const title = input.title.trim();
      if (!chatId) {
        throw new Error('Existing subgroup chat ID is required.');
      }
      if (!title) {
        throw new Error('Subgroup title is required.');
      }
      const participantWids = uniqueStrings(input.participantWids);
      if (participantWids.length === 0) {
        throw new Error('At least one subgroup participant is required.');
      }
      return provisionManagedCommunitySubgroup(deps, {
        scopeId: input.scopeId,
        parentCommunityWid: input.parentCommunityWid,
        created: existingCreatedGroup(chatId, title, participantWids, input.participants),
        participantWids,
        creationPolicy: input.creationPolicy,
        ...(input.description ? { description: input.description } : {}),
        linkMode: 'resume',
        attendeeMode: 'allow_invited',
        reconcileParentCommunityPolicy: () => reconcileParentCommunityPolicy(
          input.parentCommunityWid,
          input.creationPolicy
        )
      });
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
  created: CreatedGroup;
  participantTargets?: GroupCreateParticipantTarget[] | undefined;
  participantWids?: string[] | undefined;
  description?: string | undefined;
  creationPolicy: ManagedCommunitySubgroupCreationPolicy;
  linkMode: 'verified_create' | 'resume';
  attendeeMode: 'require_present' | 'allow_invited';
  reconcileParentCommunityPolicy: () => Promise<void>;
}

async function provisionManagedCommunitySubgroup(
  deps: PluginCommunityOperationsDeps,
  input: ManagedCommunitySubgroupProvisioningRunInput
): Promise<ManagedCommunitySubgroupProvisioningResult> {
  let created = input.created;
  let provisioning: ManagedCommunitySubgroupProvisioningContext = {
    scopeId: input.scopeId,
    parentCommunityWid: input.parentCommunityWid,
    created,
    standaloneRegistered: false,
    attendeesVerified: false,
    communityLinkConfirmed: input.linkMode === 'verified_create',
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

  const participantTargets = input.participantTargets ?? await createPostCreateSubgroupStage(
    'verify_attendees',
    provisioning,
    () => groupCreateParticipantTargets(deps.identityAddresses, input.participantWids ?? [])
  );
  if (participantTargets.length === 0) {
    throw new ManagedCommunitySubgroupProvisioningError(
      'verify_attendees',
      snapshotManagedCommunitySubgroupProvisioningContext(provisioning),
      new Error('At least one subgroup participant is required.')
    );
  }
  const attendeeResult = await createPostCreateSubgroupStage(
    'verify_attendees',
    provisioning,
    () => ensureSubgroupAttendees(
      deps.transport,
      deps.identityAddresses,
      created.chatId,
      participantTargets,
      input.attendeeMode === 'allow_invited',
      created.participants
    )
  );
  created = withReconciledCreatedGroupParticipants(created, attendeeResult);
  provisioning = {
    ...provisioning,
    created,
    attendeesVerified: true
  };

  if (input.linkMode === 'resume') {
    await createPostCreateSubgroupStage(
      'link_parent',
      provisioning,
      () => ensureExpectedCommunityParent(deps.transport, created.chatId, input.parentCommunityWid)
    );
    provisioning = {
      ...provisioning,
      communityLinkConfirmed: true
    };
  }
  await createPostCreateSubgroupStage(
    'register_linked_child',
    provisioning,
    () => deps.groups.registerLinkedCommunityChild({
      childChatId: created.chatId,
      parentCommunityChatId: input.parentCommunityWid,
      displayName: created.title,
      scopeId: input.scopeId,
      metadataSource: input.linkMode === 'resume'
        ? 'plugin.communitySubgroup.resume'
        : 'plugin.communitySubgroup.create',
      transport: deps.transport
    })
  );
  provisioning = {
    ...provisioning,
    linkedChildRegistered: true
  };

  const policy = input.creationPolicy;
  const description = input.description?.trim();
  if (description) {
    await createPostCreateSubgroupStage(
      'set_description',
      provisioning,
      () => deps.transport.setGroupDescription(created.chatId, description)
    );
  }
  await createPostCreateSubgroupStage(
    'set_disappearing_messages',
    provisioning,
    () => deps.transport.setGroupDisappearingMessages(
      created.chatId,
      disappearingMessagesSeconds(policy.disappearingMessages)
    )
  );
  await createPostCreateSubgroupStage(
    'set_info_permission',
    provisioning,
    () => deps.transport.setGroupInfoAdminsOnly(
      created.chatId,
      policy.infoEditPermission === 'admins_only'
    )
  );
  await createPostCreateSubgroupStage(
    'set_message_permission',
    provisioning,
    () => deps.transport.setGroupMessagesAdminsOnly(
      created.chatId,
      policy.sendMessagesPermission === 'admins_only'
    )
  );
  await createPostCreateSubgroupStage(
    'set_member_add_permission',
    provisioning,
    () => deps.transport.setGroupAddMembersAdminsOnly(
      created.chatId,
      policy.memberAddPermission === 'admins_only'
    )
  );
  await createPostCreateSubgroupStage(
    'set_membership_approval',
    provisioning,
    () => deps.transport.setGroupMembershipApprovalMode(created.chatId, policy.joinApproval)
  );

  const participantCount = await deps.groups.syncCurrentGroupMembers(created.chatId, deps.transport).catch(() => undefined);
  await createPostCreateSubgroupStage(
    'reconcile_parent_policy',
    provisioning,
    input.reconcileParentCommunityPolicy
  );
  return {
    created,
    ...(participantCount !== undefined ? { participantCount } : {})
  };
}

interface IncompleteCommunitySubgroupCheckpointInput {
  scopeId: string;
  parentCommunityWid: string;
  created: CreatedGroup;
  participantTargets: GroupCreateParticipantTarget[];
  cause: unknown;
}

async function checkpointIncompleteCommunitySubgroup(
  deps: PluginCommunityOperationsDeps,
  input: IncompleteCommunitySubgroupCheckpointInput
): Promise<never> {
  let created = input.created;
  let provisioning: ManagedCommunitySubgroupProvisioningContext = {
    scopeId: input.scopeId,
    parentCommunityWid: input.parentCommunityWid,
    created,
    standaloneRegistered: false,
    attendeesVerified: false,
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
  const attendees = await createPostCreateSubgroupStage(
    'verify_attendees',
    provisioning,
    () => ensureSubgroupAttendees(
      deps.transport,
      deps.identityAddresses,
      created.chatId,
      input.participantTargets,
      true,
      created.participants
    )
  );
  created = withReconciledCreatedGroupParticipants(created, attendees);
  provisioning = {
    ...provisioning,
    created,
    attendeesVerified: true
  };
  throw new ManagedCommunitySubgroupProvisioningError(
    'link_parent',
    snapshotManagedCommunitySubgroupProvisioningContext(provisioning),
    input.cause
  );
}

function existingCreatedGroup(
  chatId: string,
  title: string,
  participantWids: string[],
  persistedParticipants: CreatedGroup['participants'] | undefined
): CreatedGroup {
  return {
    chatId,
    title,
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

async function ensureExpectedCommunityParent(
  transport: Pick<
    TransportAdapter,
    'getGroupMetadataSnapshot' | 'getCommunityLinkedGroups' | 'linkCommunityGroup'
  >,
  chatId: string,
  expectedParentCommunityWid: string
): Promise<void> {
  const before = await readCommunityParentEvidence(
    transport,
    chatId,
    expectedParentCommunityWid
  );
  if (communityParentEvidenceConfirmsExpected(
    before,
    chatId,
    expectedParentCommunityWid
  )) {
    return;
  }
  assertCommunityParentEvidenceReadable(before, chatId, expectedParentCommunityWid);

  await transport.linkCommunityGroup(chatId, expectedParentCommunityWid);
}

interface CommunityParentEvidence {
  observedChildParent?: string | undefined;
  parentListsChild?: boolean | undefined;
  childMetadataError?: unknown;
  parentLinkedGroupsError?: unknown;
}

async function readCommunityParentEvidence(
  transport: Pick<TransportAdapter, 'getGroupMetadataSnapshot' | 'getCommunityLinkedGroups'>,
  chatId: string,
  expectedParentCommunityWid: string
): Promise<CommunityParentEvidence> {
  const [childMetadata, parentLinkedGroups] = await Promise.allSettled([
    transport.getGroupMetadataSnapshot(chatId),
    transport.getCommunityLinkedGroups(expectedParentCommunityWid)
  ]);
  return {
    ...(childMetadata.status === 'fulfilled'
      ? {
          observedChildParent: linkedParentForSubgroup(
            childMetadata.value.linkedParent,
            chatId
          )
        }
      : { childMetadataError: childMetadata.reason }),
    ...(parentLinkedGroups.status === 'fulfilled'
      ? {
          parentListsChild: parentLinkedGroups.value.some((group) => group.chatId === chatId)
        }
      : { parentLinkedGroupsError: parentLinkedGroups.reason })
  };
}

function communityParentEvidenceConfirmsExpected(
  evidence: CommunityParentEvidence,
  chatId: string,
  expectedParentCommunityWid: string
): boolean {
  if (evidence.observedChildParent) {
    assertExpectedCommunityParent(
      chatId,
      evidence.observedChildParent,
      expectedParentCommunityWid
    );
    return true;
  }
  return evidence.parentListsChild === true;
}

function assertCommunityParentEvidenceReadable(
  evidence: CommunityParentEvidence,
  chatId: string,
  expectedParentCommunityWid: string
): void {
  const failures = [
    evidence.childMetadataError === undefined
      ? undefined
      : `child metadata: ${errorMessage(evidence.childMetadataError)}`,
    evidence.parentLinkedGroupsError === undefined
      ? undefined
      : `parent linked-group list: ${errorMessage(evidence.parentLinkedGroupsError)}`
  ].filter((failure): failure is string => Boolean(failure));
  if (failures.length > 0) {
    throw new Error(
      `Cannot safely determine whether subgroup ${chatId} is already linked to ` +
      `${expectedParentCommunityWid}: ${failures.join('; ')}`
    );
  }
}

function linkedParentForSubgroup(
  linkedParent: string | undefined,
  chatId: string
): string | undefined {
  const normalized = linkedParent?.trim();
  return normalized && normalized !== chatId ? normalized : undefined;
}

function assertExpectedCommunityParent(
  chatId: string,
  observedParentCommunityWid: string,
  expectedParentCommunityWid: string
): void {
  if (observedParentCommunityWid !== expectedParentCommunityWid) {
    throw new Error(
      `Subgroup ${chatId} is already linked to parent community ${observedParentCommunityWid}; ` +
      `expected ${expectedParentCommunityWid}.`
    );
  }
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))].sort();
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

async function ensureSubgroupAttendees(
  transport: Pick<TransportAdapter, 'addParticipant' | 'getGroupParticipants'>,
  identityAddresses: Pick<IdentityAddressService, 'resolveStableIdentity'>,
  chatId: string,
  targets: GroupCreateParticipantTarget[],
  allowInvited = false,
  persistedParticipants: CreatedGroup['participants'] = {}
): Promise<SubgroupAttendeeReconciliation> {
  const initial = await waitForSubgroupAttendees(transport, identityAddresses, chatId, targets, 1, 500);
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

    const addResult = normalizedAddParticipantResult(
      target.createWid,
      await transport.addParticipant(chatId, target.createWid)
    );
    outcomes.push({
      target,
      participant: createdParticipantResultFromAdd(addResult)
    });
    if (!allowInvited || addResult.status !== 'invited') {
      targetsRequiringPresence.push(target);
    }
  }

  const final = targetsRequiringPresence.length > 0
    ? await waitForSubgroupAttendees(transport, identityAddresses, chatId, targetsRequiringPresence, 6, 500)
    : {
        matchedWids: [],
        matchedTargets: [],
        missing: []
      };
  if (final.missing.length > 0) {
    throw new Error(`Subgroup ${chatId} is missing attendee(s): ${final.missing.map((target) => target.sourceWid).join(', ')}`);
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

function withReconciledCreatedGroupParticipants(
  created: CreatedGroup,
  reconciliation: SubgroupAttendeeReconciliation
): CreatedGroup {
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
  };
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

async function persistedInvitationOutcome(
  identityAddresses: Pick<IdentityAddressService, 'resolveStableIdentity'>,
  participants: CreatedGroup['participants'],
  target: GroupCreateParticipantTarget
): Promise<CreatedGroupParticipantResult | undefined> {
  for (const [participantWid, participant] of Object.entries(participants)) {
    if (!participant?.isInviteV4Sent) {
      continue;
    }
    const identity = await identityAddresses.resolveStableIdentity(participantWid);
    if (identity.identityId === target.identityId) {
      return participant;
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

async function parentCommunityBotIsAdminForCreate(
  deps: Pick<PluginCommunityOperationsDeps, 'groups' | 'transport'>,
  parentCommunityWid: string
): Promise<boolean> {
  try {
    return (await deps.transport.getGroupCapabilities(parentCommunityWid)).botIsAdmin;
  } catch (error) {
    const cached = await deps.groups.getGroupStatus(parentCommunityWid).catch(() => null);
    if (cached?.latestCapability) {
      return cached.latestCapability.botIsAdmin;
    }
    throw error;
  }
}

async function createSubgroupStage<T>(stage: string, run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    throw subgroupStageError(stage, error);
  }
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

function subgroupStageError(stage: string, error: unknown): Error {
  return new Error(`Managed community subgroup failed while ${stage}: ${errorMessage(error)}`);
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
    case 'verify_linked_result':
      return 'validating the verified linked subgroup result';
    case 'register_standalone':
      return 'registering standalone group in managed scope';
    case 'verify_attendees':
      return 'verifying subgroup attendees';
    case 'link_parent':
      return 'linking standalone group to parent community';
    case 'register_linked_child':
      return 'registering linked community child';
    case 'set_description':
      return 'setting subgroup description';
    case 'set_disappearing_messages':
      return 'setting subgroup disappearing messages';
    case 'set_info_permission':
      return 'setting subgroup info permission';
    case 'set_message_permission':
      return 'setting subgroup message permission';
    case 'set_member_add_permission':
      return 'setting subgroup member-add permission';
    case 'set_membership_approval':
      return 'setting subgroup membership approval';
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
