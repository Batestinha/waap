import { setTimeout as sleep } from 'node:timers/promises';
import type { PrismaClient } from '@prisma/client';
import { EnrollmentStatus } from '@prisma/client';
import type { ChatArchivePolicy, ChatArchiveReplayResult, ChatArchiveService } from '../../chatArchive';
import type { RuntimeConfigService } from '../../config/configModel';
import type { AppConfig } from '../../config/runtimeConfig';
import { dismantleManagedGroupWithArchiveReplay } from '../../governance/groups/groupDismantleRunner';
import type { DismantleManagedGroupResult } from '../../governance/groups/groupLifecycle';
import type { GroupManager } from '../../governance/groups/groupManager';
import type { CreatedGroup, TransportAdapter } from '../../transport/transportTypes';

export interface PluginCommunityOperationsDeps {
  db: PrismaClient;
  whatsAppAccountId: string;
  runtimeBindingId?: string | undefined;
  config: AppConfig;
  runtimeConfig: RuntimeConfigService;
  groups: GroupManager;
  transport: TransportAdapter;
  chatArchive: ChatArchiveService;
}

export interface ManagedCommunitySubgroupProvisioningResult {
  created: CreatedGroup;
  participantCount?: number | undefined;
}

export type ManagedCommunitySubgroupProvisioningStage =
  | 'register_standalone'
  | 'verify_attendees'
  | 'link_parent'
  | 'register_linked_child'
  | 'set_description'
  | 'set_disappearing_messages'
  | 'set_info_permission'
  | 'set_message_permission'
  | 'set_member_add_permission'
  | 'set_membership_approval';

export interface ManagedCommunitySubgroupProvisioningContext {
  scopeId: string;
  parentCommunityWid: string;
  created: CreatedGroup;
  standaloneRegistered: boolean;
  attendeesVerified: boolean;
  communityLinkConfirmed: boolean;
  linkedChildRegistered: boolean;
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

export function isManagedCommunitySubgroupProvisioningError(
  error: unknown
): error is ManagedCommunitySubgroupProvisioningError {
  return error instanceof ManagedCommunitySubgroupProvisioningError;
}

export interface PluginCommunityOperations {
  communityGroupWidForScope(scopeId: string): Promise<string | undefined>;
  communityAnnouncementGroupWidForScope(scopeId: string): Promise<string | undefined>;
  communityParentGroupWidForGroup(groupWid: string): Promise<string | undefined>;
  isCommunityChildGroup(groupWid: string): Promise<boolean>;
  ensureChatArchivePolicyForScope(scopeId: string): Promise<ChatArchivePolicy>;
  createManagedCommunitySubgroup(input: {
    scopeId: string;
    actorWid: string;
    title: string;
    description?: string | undefined;
    participantWids: string[];
    parentCommunityWid: string;
    creationPolicy: ManagedCommunitySubgroupCreationPolicy;
  }): Promise<ManagedCommunitySubgroupProvisioningResult>;
  createGroup(input: {
    title: string;
    participantWids: string[];
    parentGroupWid?: string | undefined;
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
      const participantWids = await groupCreateParticipantWids(deps.transport, input.participantWids);
      return deps.transport.createGroup(input.title, participantWids, {
        ...(input.parentGroupWid ? { parentGroupId: input.parentGroupWid } : {}),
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
      const disappearingSeconds = disappearingMessagesSeconds(policy.disappearingMessages);
      const infoAdminsOnly = policy.infoEditPermission === 'admins_only';
      const messagesAdminsOnly = policy.sendMessagesPermission === 'admins_only';
      const memberAddAdminsOnly = policy.memberAddPermission === 'admins_only';

      await bestEffortParentCommunityPolicyMutation(() =>
        deps.transport.setCommunityGroupCreateEveryoneAllowed(
          input.parentCommunityWid,
          policy.parentGroupCreatePermission === 'everyone'
        )
      );
      await bestEffortParentCommunityPolicyMutation(() =>
        deps.transport.setCommunityMemberAddEveryoneAllowed(
          input.parentCommunityWid,
          policy.parentMemberAddPermission === 'everyone'
        )
      );

      const participantTargets = await groupCreateParticipantTargets(deps.transport, input.participantWids);
      if (participantTargets.length === 0) {
        throw new Error('At least one subgroup participant is required.');
      }
      const participantWids = uniqueStrings(participantTargets.map((target) => target.createWid));
      const childGroupOptions = {
        messageTimer: disappearingSeconds,
        autoSendInviteV4: policy.autoSendInviteV4,
        memberAddMode: memberAddAdminsOnly,
        membershipApprovalMode: policy.joinApproval,
        isRestrict: infoAdminsOnly,
        isAnnounce: messagesAdminsOnly
      };
      let created = await createSubgroupStage(
        'creating standalone attendee group',
        () => deps.transport.createGroup(title, participantWids, childGroupOptions)
      );
      if (!created.title.trim()) {
        created = { ...created, title };
      }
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

      const verifiedParticipantWids = await createPostCreateSubgroupStage(
        'verify_attendees',
        provisioning,
        () => ensureSubgroupAttendees(deps.transport, created.chatId, participantTargets)
      );
      created = withVerifiedCreatedGroupParticipants(created, verifiedParticipantWids);
      provisioning = {
        ...provisioning,
        created,
        attendeesVerified: true
      };
      await createPostCreateSubgroupStage(
        'link_parent',
        provisioning,
        () => deps.transport.linkCommunityGroup(created.chatId, input.parentCommunityWid)
      );
      provisioning = {
        ...provisioning,
        communityLinkConfirmed: true
      };
      await createPostCreateSubgroupStage('register_linked_child', provisioning, () => deps.groups.registerLinkedCommunityChild({
        childChatId: created.chatId,
        parentCommunityChatId: input.parentCommunityWid,
        displayName: created.title,
        scopeId: input.scopeId,
        metadataSource: 'plugin.communitySubgroup.create',
        transport: deps.transport
      }));
      provisioning = {
        ...provisioning,
        linkedChildRegistered: true
      };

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
        () => deps.transport.setGroupDisappearingMessages(created.chatId, disappearingSeconds)
      );
      await createPostCreateSubgroupStage(
        'set_info_permission',
        provisioning,
        () => deps.transport.setGroupInfoAdminsOnly(created.chatId, infoAdminsOnly)
      );
      await createPostCreateSubgroupStage(
        'set_message_permission',
        provisioning,
        () => deps.transport.setGroupMessagesAdminsOnly(created.chatId, messagesAdminsOnly)
      );
      await createPostCreateSubgroupStage(
        'set_member_add_permission',
        provisioning,
        () => deps.transport.setGroupAddMembersAdminsOnly(created.chatId, memberAddAdminsOnly)
      );
      await createPostCreateSubgroupStage(
        'set_membership_approval',
        provisioning,
        () => deps.transport.setGroupMembershipApprovalMode(created.chatId, policy.joinApproval)
      );

      const participantCount = await deps.groups.syncCurrentGroupMembers(created.chatId, deps.transport).catch(() => undefined);
      return {
        created,
        ...(participantCount !== undefined ? { participantCount } : {})
      };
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
  transport: Pick<TransportAdapter, 'getContactAliases'>,
  participantWids: string[]
): Promise<string[]> {
  return uniqueStrings((await groupCreateParticipantTargets(transport, participantWids)).map((target) => target.createWid));
}

interface GroupCreateParticipantTarget {
  requestedWid: string;
  createWid: string;
  aliases: string[];
}

async function groupCreateParticipantTargets(
  transport: Pick<TransportAdapter, 'getContactAliases'>,
  participantWids: string[]
): Promise<GroupCreateParticipantTarget[]> {
  const requestedWids = uniqueStrings(participantWids);
  if (requestedWids.length === 0) {
    return [];
  }
  const getContactAliases = typeof transport.getContactAliases === 'function'
    ? transport.getContactAliases.bind(transport)
    : undefined;
  if (!getContactAliases) {
    return requestedWids.map((wid) => ({
      requestedWid: wid,
      createWid: wid,
      aliases: [wid]
    }));
  }
  return Promise.all(requestedWids.map(async (wid) => {
    const aliases = uniqueStrings([wid, ...await getContactAliases(wid).catch(() => [wid])]);
    return {
      requestedWid: wid,
      createWid: preferredGroupCreateWid(aliases),
      aliases
    };
  }));
}

function preferredGroupCreateWid(wids: string[]): string {
  const normalized = uniqueStrings(wids);
  return normalized.find(isPhoneWid) ?? normalized.find((wid) => wid.endsWith('@lid')) ?? normalized[0] ?? '';
}

function isPhoneWid(wid: string): boolean {
  return wid.endsWith('@c.us');
}

async function ensureSubgroupAttendees(
  transport: Pick<TransportAdapter, 'addParticipant' | 'getGroupParticipants'>,
  chatId: string,
  targets: GroupCreateParticipantTarget[]
): Promise<string[]> {
  const initial = await waitForSubgroupAttendees(transport, chatId, targets, 1, 500);
  if (initial.missing.length === 0) {
    return initial.matchedWids;
  }

  for (const target of initial.missing) {
    await transport.addParticipant(chatId, target.createWid);
  }

  const final = await waitForSubgroupAttendees(transport, chatId, targets, 6, 500);
  if (final.missing.length > 0) {
    throw new Error(`Subgroup ${chatId} is missing attendee(s): ${final.missing.map((target) => target.requestedWid).join(', ')}`);
  }
  return final.matchedWids;
}

async function waitForSubgroupAttendees(
  transport: Pick<TransportAdapter, 'getGroupParticipants'>,
  chatId: string,
  targets: GroupCreateParticipantTarget[],
  attempts: number,
  delayMs: number
): Promise<SubgroupAttendeeVerification> {
  let verification: SubgroupAttendeeVerification = {
    matchedWids: [],
    missing: targets
  };
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) {
      await sleep(delayMs);
    }
    const participantWids = (await transport.getGroupParticipants(chatId)).map((participant) => participant.wid);
    verification = verifySubgroupAttendees(participantWids, targets);
    if (verification.missing.length === 0) {
      return verification;
    }
  }
  return verification;
}

interface SubgroupAttendeeVerification {
  matchedWids: string[];
  missing: GroupCreateParticipantTarget[];
}

function verifySubgroupAttendees(participantWids: string[], targets: GroupCreateParticipantTarget[]): SubgroupAttendeeVerification {
  const current = new Set(participantWids);
  const matchedWids: string[] = [];
  const missing: GroupCreateParticipantTarget[] = [];
  for (const target of targets) {
    const matchedWid = target.aliases.find((alias) => current.has(alias)) ??
      (current.has(target.createWid) ? target.createWid : undefined);
    if (matchedWid) {
      matchedWids.push(matchedWid);
    } else {
      missing.push(target);
    }
  }
  return {
    matchedWids: uniqueStrings(matchedWids),
    missing
  };
}

function withVerifiedCreatedGroupParticipants(created: CreatedGroup, participantWids: string[]): CreatedGroup {
  const participants = { ...created.participants };
  for (const participantWid of participantWids) {
    participants[participantWid] = participants[participantWid] ?? {
      isGroupCreator: false,
      isInviteV4Sent: false
    };
  }
  return {
    ...created,
    participants
  };
}

async function bestEffortParentCommunityPolicyMutation(mutation: () => Promise<void>): Promise<void> {
  try {
    await mutation();
  } catch {
    // Parent community permission updates are policy sync, not a precondition for creating the event group.
  }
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

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function managedCommunitySubgroupProvisioningStageLabel(
  stage: ManagedCommunitySubgroupProvisioningStage
): string {
  switch (stage) {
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
