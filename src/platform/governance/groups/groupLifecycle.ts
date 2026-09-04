import type { CommunityLinkedGroup, GroupCapabilities, GroupMetadataSnapshot, TransportAdapter } from '../../transport/transportTypes';
import { isTransportGroupNotFoundError } from '../../transport/transportErrors';
import type { IdentityAddressService } from '../../identity/identityAddressService';

export type DismantleIdentityAddressResolver = Pick<IdentityAddressService, 'resolveStableIdentity'>;

export type DismantleManagedGroupStepName =
  | 'listCommunityChildren'
  | 'dismantleCommunityChild'
  | 'preflightGroupDismantle'
  | 'preflightCommunityDismantle'
  | 'deactivateCommunity'
  | 'dismantleCommunityRootGroup'
  | 'readMetadata'
  | 'checkCapabilities'
  | 'resolveBotIdentity'
  | 'fetchParticipants'
  | 'removeParticipants'
  | 'unlinkCommunity'
  | 'leaveGroup'
  | 'verifyWhatsAppAbsence'
  | 'deleteChat'
  | 'managementCleanup';

export type DismantleManagedGroupStepStatus = 'succeeded' | 'failed' | 'skipped' | 'partial';

export interface DismantleManagedGroupStep {
  name: DismantleManagedGroupStepName;
  status: DismantleManagedGroupStepStatus;
  message?: string | undefined;
  details?: Record<string, unknown> | undefined;
}

export interface DismantleManagedGroupResult {
  chatId: string;
  alreadyAbsent: boolean;
  steps: DismantleManagedGroupStep[];
  removedParticipantWids: string[];
  failedParticipantRemovals: Array<{ wid: string; message: string }>;
  capabilityCheckFailed?: string | undefined;
  botWidLookupFailed?: string | undefined;
  participantFetchFailed?: string | undefined;
  participantRemovalSkippedReason?: string | undefined;
  linkedParentChatId?: string | undefined;
  communityUnlinked: boolean;
  communityUnlinkFailed?: string | undefined;
  left: boolean;
  whatsAppAbsenceVerified?: boolean | undefined;
  whatsAppAbsenceVerificationFailed?: string | undefined;
  leaveFailed?: string | undefined;
  chatDeleted: boolean;
  chatDeleteFailed?: string | undefined;
  chatDeleteSkippedReason?: string | undefined;
  communityDeactivated?: boolean | undefined;
  communityDeactivateFailed?: string | undefined;
  managementMarkedLeft?: boolean | undefined;
  managementMarkLeftFailed?: string | undefined;
  childResults?: DismantleManagedGroupResult[] | undefined;
}

export interface DismantleGroupManagementRegistry {
  markLeft(chatId: string): Promise<number | void>;
}

export async function dismantleManagedGroup(input: {
  transport: TransportAdapter;
  identityAddresses: DismantleIdentityAddressResolver;
  chatId: string;
  beforeGroupDismantle?: ((chatId: string) => Promise<void>) | undefined;
  skipCommunityUnlinkReason?: string | undefined;
}): Promise<DismantleManagedGroupResult> {
  const steps: DismantleManagedGroupStep[] = [];

  let metadata: GroupMetadataSnapshot | null;
  try {
    metadata = await input.transport.getGroupMetadataSnapshot(input.chatId);
    steps.push({ name: 'readMetadata', status: 'succeeded', details: { source: metadata.source } });
  } catch (error) {
    if (isTransportGroupNotFoundError(error)) {
      steps.push({
        name: 'readMetadata',
        status: 'skipped',
        message: 'WhatsApp group is already absent.',
        details: { code: error.code }
      });
      return alreadyAbsentDismantleResult(input.chatId, steps);
    }
    steps.push({ name: 'readMetadata', status: 'failed', message: errorMessage(error) });
    metadata = null;
  }
  const linkedParentChatId = metadata?.linkedParent && metadata.linkedParent !== input.chatId
    ? metadata.linkedParent
    : undefined;
  let capabilityCheckFailed: string | undefined;
  const capabilities = await input.transport.getGroupCapabilities(input.chatId).then((snapshot) => {
    steps.push({ name: 'checkCapabilities', status: 'succeeded' });
    return snapshot;
  }).catch((error) => {
    capabilityCheckFailed = errorMessage(error);
    steps.push({ name: 'checkCapabilities', status: 'failed', message: capabilityCheckFailed });
    return null;
  });
  assertGroupDismantlePreflight({
    chatId: input.chatId,
    capabilities,
    capabilityCheckFailed,
    steps
  });

  await input.beforeGroupDismantle?.(input.chatId);

  let botWidLookupFailed: string | undefined;
  const botIdentityId = await input.transport.getCurrentBotWid().then(async (wid) => {
    if (!wid) {
      steps.push({ name: 'resolveBotIdentity', status: 'failed', message: 'Bot identity could not be resolved.' });
      return null;
    }
    const identity = await input.identityAddresses.resolveStableIdentity(wid);
    steps.push({ name: 'resolveBotIdentity', status: 'succeeded', details: { identityId: identity.identityId } });
    return identity.identityId;
  }).catch((error) => {
    botWidLookupFailed = errorMessage(error);
    steps.push({ name: 'resolveBotIdentity', status: 'failed', message: botWidLookupFailed });
    return null;
  });
  let participantFetchFailed: string | undefined;
  let participantRemovalSkippedReason: string | undefined;
  const removedParticipantWids: string[] = [];
  const failedParticipantRemovals: Array<{ wid: string; message: string }> = [];
  const canAttemptParticipantRemoval = canRemoveParticipants(capabilities);

  if (!canAttemptParticipantRemoval) {
    participantRemovalSkippedReason = 'Bot cannot remove group members.';
    steps.push({ name: 'removeParticipants', status: 'skipped', message: participantRemovalSkippedReason });
  } else if (!botIdentityId) {
    participantRemovalSkippedReason = 'Bot identity could not be resolved.';
    steps.push({ name: 'removeParticipants', status: 'skipped', message: participantRemovalSkippedReason });
  } else {
    const participants = await input.transport.getGroupParticipants(input.chatId).catch((error) => {
      participantFetchFailed = errorMessage(error);
      steps.push({ name: 'fetchParticipants', status: 'failed', message: participantFetchFailed });
      return [];
    });
    if (!participantFetchFailed) {
      steps.push({ name: 'fetchParticipants', status: 'succeeded', details: { count: participants.length } });
    }
    if (participantFetchFailed) {
      steps.push({ name: 'removeParticipants', status: 'skipped', message: 'Participant fetch failed.' });
    } else {
      for (const participant of participants) {
        if (!participant.wid) {
          continue;
        }
        let participantIdentityId: string;
        try {
          participantIdentityId = (await input.identityAddresses.resolveStableIdentity(participant.wid)).identityId;
        } catch (error) {
          failedParticipantRemovals.push({
            wid: participant.wid,
            message: `Authoritative identity resolution failed: ${errorMessage(error)}`
          });
          continue;
        }
        if (participantIdentityId === botIdentityId) {
          continue;
        }
        try {
          await input.transport.removeParticipant(input.chatId, participant.wid);
          removedParticipantWids.push(participant.wid);
        } catch (error) {
          failedParticipantRemovals.push({
            wid: participant.wid,
            message: errorMessage(error)
          });
        }
      }
      steps.push({
        name: 'removeParticipants',
        status: participantRemovalStatus(removedParticipantWids.length, failedParticipantRemovals.length),
        details: {
          removedCount: removedParticipantWids.length,
          failedCount: failedParticipantRemovals.length
        },
        ...(failedParticipantRemovals.length
          ? { message: `${failedParticipantRemovals.length} participant removal(s) failed.` }
          : {})
      });
    }
  }

  let communityUnlinked = false;
  let communityUnlinkFailed: string | undefined;
  if (linkedParentChatId && input.skipCommunityUnlinkReason) {
    steps.push({
      name: 'unlinkCommunity',
      status: 'skipped',
      message: input.skipCommunityUnlinkReason,
      details: { parentCommunityChatId: linkedParentChatId }
    });
  } else if (linkedParentChatId) {
    try {
      await input.transport.unlinkCommunityGroup(input.chatId, linkedParentChatId);
      communityUnlinked = true;
    } catch (error) {
      communityUnlinkFailed = errorMessage(error);
    }
    steps.push({
      name: 'unlinkCommunity',
      status: communityUnlinked ? 'succeeded' : 'failed',
      ...(communityUnlinkFailed ? { message: communityUnlinkFailed } : {}),
      details: { parentCommunityChatId: linkedParentChatId }
    });
  } else {
    steps.push({ name: 'unlinkCommunity', status: 'skipped', message: 'Group is not linked to a parent community.' });
  }

  let leaveAcknowledged = capabilities?.botIsMember === false;
  let leaveFailed: string | undefined;
  if (leaveAcknowledged) {
    steps.push({ name: 'leaveGroup', status: 'skipped', message: 'Bot is already not a group member.' });
  } else {
    try {
      await input.transport.leaveGroup(input.chatId);
      leaveAcknowledged = true;
    } catch (error) {
      leaveFailed = errorMessage(error);
    }
    steps.push({
      name: 'leaveGroup',
      status: leaveAcknowledged ? 'succeeded' : 'failed',
      ...(leaveFailed ? { message: leaveFailed } : {})
    });
  }
  let chatDeleted = false;
  let chatDeleteFailed: string | undefined;
  let chatDeleteSkippedReason: string | undefined;
  try {
    chatDeleted = await input.transport.deleteChat(input.chatId);
  } catch (error) {
    if (isUnsupportedTransportMethodError(error, 'deleteChat')) {
      chatDeleteSkippedReason = errorMessage(error);
    } else {
      chatDeleteFailed = errorMessage(error);
    }
  }
  steps.push({
    name: 'deleteChat',
    status: chatDeleted ? 'succeeded' : chatDeleteSkippedReason ? 'skipped' : 'failed',
    ...(chatDeleteSkippedReason || chatDeleteFailed ? { message: chatDeleteSkippedReason ?? chatDeleteFailed } : {})
  });
  const result: DismantleManagedGroupResult = {
    chatId: input.chatId,
    alreadyAbsent: false,
    steps,
    removedParticipantWids,
    failedParticipantRemovals,
    ...(capabilityCheckFailed ? { capabilityCheckFailed } : {}),
    ...(botWidLookupFailed ? { botWidLookupFailed } : {}),
    ...(participantFetchFailed ? { participantFetchFailed } : {}),
    ...(participantRemovalSkippedReason ? { participantRemovalSkippedReason } : {}),
    ...(linkedParentChatId ? { linkedParentChatId } : {}),
    communityUnlinked,
    ...(communityUnlinkFailed ? { communityUnlinkFailed } : {}),
    left: false,
    ...(leaveFailed ? { leaveFailed } : {}),
    chatDeleted,
    ...(chatDeleteFailed ? { chatDeleteFailed } : {}),
    ...(chatDeleteSkippedReason ? { chatDeleteSkippedReason } : {})
  };
  await verifyWhatsAppAbsence(input.transport, result);
  return result;
}

export class GroupDismantlePreflightError extends Error {
  constructor(
    message: string,
    readonly steps: DismantleManagedGroupStep[]
  ) {
    super(message);
    this.name = 'GroupDismantlePreflightError';
  }
}

export class CommunityDismantlePreflightError extends Error {
  constructor(
    message: string,
    readonly steps: DismantleManagedGroupStep[]
  ) {
    super(message);
    this.name = 'CommunityDismantlePreflightError';
  }
}

export async function dismantleCommunity(input: {
  transport: TransportAdapter;
  identityAddresses: DismantleIdentityAddressResolver;
  chatId: string;
  beforeGroupDismantle?: ((chatId: string) => Promise<void>) | undefined;
}): Promise<DismantleManagedGroupResult> {
  const steps: DismantleManagedGroupStep[] = [];
  let metadata: GroupMetadataSnapshot;
  try {
    metadata = await input.transport.getGroupMetadataSnapshot(input.chatId);
    steps.push({ name: 'readMetadata', status: 'succeeded', details: { source: metadata.source } });
  } catch (error) {
    if (isTransportGroupNotFoundError(error)) {
      steps.push({
        name: 'readMetadata',
        status: 'skipped',
        message: 'WhatsApp community is already absent.',
        details: { code: error.code }
      });
      return alreadyAbsentDismantleResult(input.chatId, steps);
    }
    steps.push({ name: 'readMetadata', status: 'failed', message: errorMessage(error) });
    throw new CommunityDismantlePreflightError(`Community metadata could not be read for ${input.chatId}: ${errorMessage(error)}`, steps);
  }

  const children = await input.transport.getCommunityLinkedGroups(input.chatId).then((linkedGroups) => {
    const normalized = uniqueLinkedChildren(input.chatId, linkedGroups);
    steps.push({
      name: 'listCommunityChildren',
      status: 'succeeded',
      details: { count: normalized.length }
    });
    return normalized;
  }).catch((error) => {
    steps.push({
      name: 'listCommunityChildren',
      status: 'failed',
      message: errorMessage(error)
    });
    throw new CommunityDismantlePreflightError(`Community child groups could not be listed for ${input.chatId}: ${errorMessage(error)}`, steps);
  });

  await assertCommunityDismantlePreflight({
    transport: input.transport,
    chatId: input.chatId,
    metadata,
    children,
    steps
  });

  await input.beforeGroupDismantle?.(input.chatId);

  const childResults: DismantleManagedGroupResult[] = [];
  const regularChildren = children.filter((child) => !child.isCommunityAnnounce);
  const announcementChildren = children.filter((child) => child.isCommunityAnnounce);
  const dismantleChild = async (
    child: CommunityLinkedGroup,
    options: { archiveBeforeMutation: boolean; announcementAfterDeactivation: boolean }
  ): Promise<void> => {
    const childResult = await dismantleManagedGroup({
      transport: input.transport,
      identityAddresses: input.identityAddresses,
      chatId: child.chatId,
      ...(options.announcementAfterDeactivation
        ? { skipCommunityUnlinkReason: 'WhatsApp announcement groups are detached by community deactivation.' }
        : {}),
      ...(options.archiveBeforeMutation && input.beforeGroupDismantle
        ? { beforeGroupDismantle: input.beforeGroupDismantle }
        : {})
    });
    childResults.push(childResult);
    const completed = groupDismantleCompleted(childResult);
    steps.push({
      name: 'dismantleCommunityChild',
      status: completed ? 'succeeded' : 'failed',
      ...(completed ? {} : { message: 'Community child group remains in the authoritative WhatsApp joined-group listing.' }),
      details: { chatId: child.chatId }
    });
  };
  for (const child of regularChildren) {
    await dismantleChild(child, { archiveBeforeMutation: true, announcementAfterDeactivation: false });
  }

  const incompleteChildren = childResults.filter((result) => !groupDismantleCompleted(result));
  if (incompleteChildren.length > 0) {
    const message = 'Community deactivation skipped because one or more child groups were not dismantled.';
    steps.push({
      name: 'deactivateCommunity',
      status: 'skipped',
      message,
      details: { failedChildChatIds: incompleteChildren.map((result) => result.chatId) }
    });
    return emptyCommunityDismantleResult(input.chatId, steps, childResults, {
      communityDeactivateFailed: message
    });
  }

  // WhatsApp owns the mandatory announcement group as part of the community.
  // Archive it before deactivation, then leave it only after WhatsApp has
  // detached it. Leaving it while the community is active may be acknowledged
  // as successful without changing membership.
  for (const child of announcementChildren) {
    await input.beforeGroupDismantle?.(child.chatId);
  }

  let communityDeactivated = false;
  let communityDeactivateFailed: string | undefined;
  let communityDeactivateEvidence: Record<string, unknown> | undefined;
  let communityDeactivateTransportFailed: string | undefined;
  try {
    await input.transport.deactivateCommunity(input.chatId);
  } catch (error) {
    communityDeactivateTransportFailed = errorMessage(error);
  }
  try {
    communityDeactivateEvidence = await verifyAuthoritativeCommunityDeactivation(
      input.transport,
      input.chatId
    );
    if (communityDeactivateTransportFailed) {
      communityDeactivateEvidence = {
        ...communityDeactivateEvidence,
        recoveredAfterTransportFailure: true
      };
    }
    communityDeactivated = true;
  } catch (error) {
    communityDeactivateFailed = communityDeactivateTransportFailed ?? errorMessage(error);
  }
  steps.push({
    name: 'deactivateCommunity',
    status: communityDeactivated ? 'succeeded' : 'failed',
    ...(communityDeactivateFailed ? { message: communityDeactivateFailed } : {}),
    ...(communityDeactivateEvidence ? { details: communityDeactivateEvidence } : {})
  });
  if (!communityDeactivated) {
    return emptyCommunityDismantleResult(input.chatId, steps, childResults, {
      communityDeactivated,
      ...(communityDeactivateFailed ? { communityDeactivateFailed } : {})
    });
  }

  for (const child of announcementChildren) {
    await dismantleChild(child, { archiveBeforeMutation: false, announcementAfterDeactivation: true });
  }

  const rootResult = await dismantleManagedGroup({
    transport: input.transport,
    identityAddresses: input.identityAddresses,
    chatId: input.chatId
  });
  const rootCompleted = groupDismantleCompleted(rootResult);
  steps.push({
    name: 'dismantleCommunityRootGroup',
    status: rootCompleted ? 'succeeded' : 'failed',
    ...(rootCompleted ? {} : { message: 'Leftover CommunityRootGroup remains in the authoritative WhatsApp joined-group listing.' }),
    details: { chatId: input.chatId }
  });

  return {
    ...rootResult,
    steps: [...steps, ...rootResult.steps],
    communityDeactivated,
    childResults
  };
}

async function verifyAuthoritativeCommunityDeactivation(
  transport: Pick<TransportAdapter, 'getGroupMetadataSnapshot'>,
  chatId: string
): Promise<Record<string, unknown>> {
  try {
    const metadata = await transport.getGroupMetadataSnapshot(chatId);
    if (metadata.isCommunity !== false) {
      throw new Error(
        `Authoritative WhatsApp metadata still identifies ${chatId} as an active community.`
      );
    }
    return {
      source: metadata.source,
      isCommunity: false
    };
  } catch (error) {
    if (isTransportGroupNotFoundError(error)) {
      return {
        source: 'whatsmeow.GetGroupInfo',
        absentFromWhatsApp: true
      };
    }
    throw error;
  }
}

export async function markDismantledGroupsLeftForArchiveLineage(input: {
  groups: DismantleGroupManagementRegistry;
  transport: TransportAdapter;
  result: DismantleManagedGroupResult;
}): Promise<void> {
  await markAlreadyAbsentGroupsLeft(input.groups, input.result);
  if (allDismantledGroupsAlreadyAbsent(input.result)) {
    return;
  }
  const liveGroups = await input.transport.getKnownGroups().catch((error) => {
    appendManagementCleanupFailure(input.result, `Live group listing failed after dismantle flow: ${errorMessage(error)}`);
    return null;
  });
  if (!liveGroups) {
    return;
  }
  const liveChatIds = new Set(liveGroups.map((group) => group.chatId));
  await markDismantledGroupResultLeftForArchiveLineage(input.groups, input.result, liveChatIds);
}

async function markDismantledGroupResultLeftForArchiveLineage(
  groups: DismantleGroupManagementRegistry,
  result: DismantleManagedGroupResult,
  liveChatIds: Set<string>
): Promise<void> {
  for (const child of result.childResults ?? []) {
    await markDismantledGroupResultLeftForArchiveLineage(groups, child, liveChatIds);
  }
  if (result.alreadyAbsent) {
    return;
  }
  applyWhatsAppAbsenceVerification(result, liveChatIds);
  if (result.whatsAppAbsenceVerified === true) {
    const reason = result.chatDeleted
      ? 'WhatsApp chat absent from live discovery after dismantle'
      : 'group absent from live discovery after dismantle flow';
    try {
      const markedRows = await groups.markLeft(result.chatId);
      const markedLeft = markedRows === undefined || markedRows > 0;
      result.managementMarkedLeft = markedLeft;
      result.steps.push({
        name: 'managementCleanup',
        status: markedLeft ? 'succeeded' : 'failed',
        message: markedLeft
          ? 'Group marked left; retained management metadata for archive lineage.'
          : 'Group was not marked left in management.',
        details: {
          reason,
          absentFromLiveGroups: true,
          retainedForArchiveLineage: markedLeft,
          ...(markedRows !== undefined ? { markedRows } : {})
        }
      });
      if (!markedLeft) {
        result.managementMarkLeftFailed = 'Group was not marked left in management.';
      }
    } catch (error) {
      result.managementMarkedLeft = false;
      result.managementMarkLeftFailed = errorMessage(error);
      result.steps.push({
        name: 'managementCleanup',
        status: 'failed',
        message: result.managementMarkLeftFailed,
        details: { reason, absentFromLiveGroups: true }
      });
    }
    return;
  }
  result.managementMarkedLeft = false;
  result.steps.push({
    name: 'managementCleanup',
    status: 'skipped',
    message: 'Group still appears in the authoritative WhatsApp joined-group listing.'
  });
}

async function verifyWhatsAppAbsence(
  transport: Pick<TransportAdapter, 'getKnownGroups'>,
  result: DismantleManagedGroupResult
): Promise<void> {
  const liveGroups = await transport.getKnownGroups().catch((error) => {
    recordWhatsAppAbsenceVerificationFailure(
      result,
      `Authoritative WhatsApp joined-group verification failed: ${errorMessage(error)}`
    );
    return null;
  });
  if (!liveGroups) {
    return;
  }
  applyWhatsAppAbsenceVerification(
    result,
    new Set(liveGroups.map((group) => group.chatId))
  );
}

function applyWhatsAppAbsenceVerification(
  result: DismantleManagedGroupResult,
  liveChatIds: Set<string>
): void {
  if (result.alreadyAbsent) {
    result.left = false;
    result.whatsAppAbsenceVerified = true;
    return;
  }
  const absent = !liveChatIds.has(result.chatId);
  result.left = absent;
  result.whatsAppAbsenceVerified = absent;
  if (absent) {
    delete result.whatsAppAbsenceVerificationFailed;
    upsertWhatsAppAbsenceStep(result, {
      name: 'verifyWhatsAppAbsence',
      status: 'succeeded',
      message: 'Group is absent from the authoritative WhatsApp joined-group listing.',
      details: { absentFromLiveGroups: true }
    });
    return;
  }
  const message = 'WhatsApp acknowledged the lifecycle requests, but the group remains in the authoritative joined-group listing.';
  result.whatsAppAbsenceVerificationFailed = message;
  upsertWhatsAppAbsenceStep(result, {
    name: 'verifyWhatsAppAbsence',
    status: 'failed',
    message,
    details: { absentFromLiveGroups: false }
  });
}

function recordWhatsAppAbsenceVerificationFailure(
  result: DismantleManagedGroupResult,
  message: string
): void {
  result.left = false;
  result.whatsAppAbsenceVerified = false;
  result.whatsAppAbsenceVerificationFailed = message;
  upsertWhatsAppAbsenceStep(result, {
    name: 'verifyWhatsAppAbsence',
    status: 'failed',
    message
  });
}

function upsertWhatsAppAbsenceStep(
  result: DismantleManagedGroupResult,
  step: DismantleManagedGroupStep
): void {
  const index = result.steps.findIndex((candidate) => candidate.name === 'verifyWhatsAppAbsence');
  if (index >= 0) {
    result.steps[index] = step;
  } else {
    result.steps.push(step);
  }
}

function appendManagementCleanupFailure(result: DismantleManagedGroupResult, message: string): void {
  for (const child of result.childResults ?? []) {
    appendManagementCleanupFailure(child, message);
  }
  if (result.alreadyAbsent) {
    return;
  }
  recordWhatsAppAbsenceVerificationFailure(result, message);
  result.managementMarkedLeft = false;
  result.managementMarkLeftFailed = message;
  result.steps.push({
    name: 'managementCleanup',
    status: 'failed',
    message
  });
}

function canRemoveParticipants(capabilities: GroupCapabilities | null): boolean {
  return capabilities === null || (capabilities.botIsMember !== false && capabilities.canRemoveMembers !== false);
}

function participantRemovalStatus(
  removedCount: number,
  failedCount: number
): DismantleManagedGroupStepStatus {
  if (failedCount === 0) {
    return 'succeeded';
  }
  return removedCount > 0 ? 'partial' : 'failed';
}

function assertGroupDismantlePreflight(input: {
  chatId: string;
  capabilities: GroupCapabilities | null;
  capabilityCheckFailed?: string | undefined;
  steps: DismantleManagedGroupStep[];
}): void {
  if (!input.capabilities) {
    const message = input.capabilityCheckFailed
      ? `Group capabilities could not be checked for ${input.chatId}: ${input.capabilityCheckFailed}`
      : `Group capabilities could not be checked for ${input.chatId}.`;
    input.steps.push({
      name: 'preflightGroupDismantle',
      status: 'failed',
      message,
      details: { groupChatId: input.chatId }
    });
    throw new GroupDismantlePreflightError(message, input.steps);
  }

  if (input.capabilities.botIsAdmin !== true) {
    const message = `Bot is not a group admin for ${input.chatId}.`;
    input.steps.push({
      name: 'preflightGroupDismantle',
      status: 'failed',
      message,
      details: {
        groupChatId: input.chatId,
        botIsMember: input.capabilities.botIsMember,
        botIsAdmin: input.capabilities.botIsAdmin,
        botIsSuperAdmin: input.capabilities.botIsSuperAdmin
      }
    });
    throw new GroupDismantlePreflightError(message, input.steps);
  }

  input.steps.push({
    name: 'preflightGroupDismantle',
    status: 'succeeded',
    details: {
      groupChatId: input.chatId,
      botIsMember: input.capabilities.botIsMember,
      botIsAdmin: input.capabilities.botIsAdmin,
      botIsSuperAdmin: input.capabilities.botIsSuperAdmin
    }
  });
}

async function assertCommunityDismantlePreflight(input: {
  transport: TransportAdapter;
  chatId: string;
  metadata: GroupMetadataSnapshot;
  children: CommunityLinkedGroup[];
  steps: DismantleManagedGroupStep[];
}): Promise<void> {
  const failures: string[] = [];
  if (input.metadata.isCommunity !== true) {
    failures.push(`${input.chatId} is not marked as a community root group.`);
  }

  const rootCapabilities = await input.transport.getGroupCapabilities(input.chatId).catch((error) => {
    failures.push(`Unable to check community owner capability for ${input.chatId}: ${errorMessage(error)}`);
    return null;
  });
  if (rootCapabilities && rootCapabilities.botIsSuperAdmin !== true) {
    failures.push(`Bot is not the community owner for ${input.chatId}.`);
  }

  const nonAdminChildren: string[] = [];
  for (const child of input.children) {
    const capabilities = await input.transport.getGroupCapabilities(child.chatId).catch((error) => {
      if (isTransportGroupNotFoundError(error)) {
        return null;
      }
      failures.push(`Unable to check child group admin capability for ${child.chatId}: ${errorMessage(error)}`);
      return null;
    });
    if (capabilities && capabilities.botIsAdmin !== true) {
      nonAdminChildren.push(child.chatId);
    }
  }
  if (nonAdminChildren.length > 0) {
    failures.push(`Bot is not an admin of child group(s): ${nonAdminChildren.join(', ')}.`);
  }

  if (failures.length > 0) {
    const message = failures.join(' ');
    input.steps.push({
      name: 'preflightCommunityDismantle',
      status: 'failed',
      message,
      details: {
        communityChatId: input.chatId,
        childChatIds: input.children.map((child) => child.chatId)
      }
    });
    throw new CommunityDismantlePreflightError(message, input.steps);
  }

  input.steps.push({
    name: 'preflightCommunityDismantle',
    status: 'succeeded',
    details: {
      communityChatId: input.chatId,
      childChatIds: input.children.map((child) => child.chatId)
    }
  });
}

function emptyCommunityDismantleResult(
  chatId: string,
  steps: DismantleManagedGroupStep[],
  childResults: DismantleManagedGroupResult[],
  extras: {
    communityDeactivated?: boolean | undefined;
    communityDeactivateFailed?: string | undefined;
  } = {}
): DismantleManagedGroupResult {
  return {
    chatId,
    alreadyAbsent: false,
    steps,
    removedParticipantWids: [],
    failedParticipantRemovals: [],
    communityUnlinked: false,
    left: false,
    chatDeleted: false,
    ...(extras.communityDeactivated !== undefined ? { communityDeactivated: extras.communityDeactivated } : {}),
    ...(extras.communityDeactivateFailed ? { communityDeactivateFailed: extras.communityDeactivateFailed } : {}),
    ...(childResults.length ? { childResults } : {})
  };
}

function groupDismantleCompleted(result: DismantleManagedGroupResult): boolean {
  return result.alreadyAbsent || result.whatsAppAbsenceVerified === true;
}

function alreadyAbsentDismantleResult(
  chatId: string,
  steps: DismantleManagedGroupStep[]
): DismantleManagedGroupResult {
  return {
    chatId,
    alreadyAbsent: true,
    steps,
    removedParticipantWids: [],
    failedParticipantRemovals: [],
    communityUnlinked: false,
    left: false,
    whatsAppAbsenceVerified: true,
    chatDeleted: false
  };
}

async function markAlreadyAbsentGroupsLeft(
  groups: DismantleGroupManagementRegistry,
  result: DismantleManagedGroupResult
): Promise<void> {
  for (const child of result.childResults ?? []) {
    await markAlreadyAbsentGroupsLeft(groups, child);
  }
  if (!result.alreadyAbsent) {
    return;
  }
  try {
    const markedRows = await groups.markLeft(result.chatId);
    const markedLeft = markedRows === undefined || markedRows > 0;
    result.managementMarkedLeft = markedLeft;
    result.steps.push({
      name: 'managementCleanup',
      status: markedLeft ? 'succeeded' : 'failed',
      message: markedLeft
        ? 'Already-absent group marked left in management.'
        : 'Already-absent group was not marked left in management.',
      details: {
        reason: 'WhatsApp group already absent before dismantle',
        retainedForArchiveLineage: markedLeft,
        ...(markedRows !== undefined ? { markedRows } : {})
      }
    });
    if (!markedLeft) {
      result.managementMarkLeftFailed = 'Already-absent group was not marked left in management.';
    }
  } catch (error) {
    result.managementMarkedLeft = false;
    result.managementMarkLeftFailed = errorMessage(error);
    result.steps.push({
      name: 'managementCleanup',
      status: 'failed',
      message: result.managementMarkLeftFailed,
      details: { reason: 'WhatsApp group already absent before dismantle' }
    });
  }
}

function allDismantledGroupsAlreadyAbsent(result: DismantleManagedGroupResult): boolean {
  return result.alreadyAbsent && (result.childResults ?? []).every(allDismantledGroupsAlreadyAbsent);
}

function uniqueLinkedChildren(parentChatId: string, children: CommunityLinkedGroup[]): CommunityLinkedGroup[] {
  const byChatId = new Map<string, CommunityLinkedGroup>();
  for (const child of children) {
    if (!child.chatId || child.chatId === parentChatId) {
      continue;
    }
    byChatId.set(child.chatId, child);
  }
  return [...byChatId.values()].sort((left, right) => left.chatId.localeCompare(right.chatId));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isUnsupportedTransportMethodError(error: unknown, methodName: string): boolean {
  if (error && typeof error === 'object') {
    const record = error as { name?: unknown; methodName?: unknown };
    if (record.name === 'TransportCapabilityError' && record.methodName === methodName) {
      return true;
    }
  }
  const message = errorMessage(error);
  return message === `No configured WhatsApp transport provider supports ${methodName}.` ||
    message === `Whatsmeow RPC transport does not support ${methodName} yet.`;
}
