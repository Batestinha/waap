import type { CommunityLinkedGroup, GroupCapabilities, GroupMetadataSnapshot, GroupParticipant, TransportAdapter } from '../../transport/transportTypes';
import { isTransportGroupNotFoundError } from '../../transport/transportErrors';
import type { IdentityAddressService } from '../../identity/identityAddressService';
import { armDismantleJoinRefusal } from './dismantleJoinRefusal';

export type DismantleIdentityAddressResolver = Pick<IdentityAddressService, 'resolveStableIdentity'>;

export * from '../../../../packages/plugin-sdk/src/group-lifecycle';
import type { DismantleManagedGroupStepName, DismantleManagedGroupStepStatus, DismantleManagedGroupStep, DismantleManagedGroupResult } from '../../../../packages/plugin-sdk/src/group-lifecycle';

export interface DismantleGroupManagementRegistry {
  markLeft(chatId: string): Promise<number | void>;
  /** 12-10: records that this bot dismantled the group (the crew's Chats page tells it apart from a group it left). */
  recordDismantled?(chatId: string, detail: { chatDeleted: boolean; parentChatId?: string }): Promise<void>;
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
  // Hold the assistant on "refuse everyone" for the whole mutation, including the
  // join-approval setting itself. Release it when this dismantle returns.
  const releaseJoinRefusal = botIdentityId
    ? armDismantleJoinRefusal(input.chatId)
    : () => undefined;
  let memberClearance: MemberClearance;
  try {
  if (!botIdentityId) {
    memberClearance = await clearMembersUntilBotIsLast({
      transport: input.transport,
      identityAddresses: input.identityAddresses,
      chatId: input.chatId,
      capabilities,
      botIdentityId,
      steps
    });
  } else {
    const joinLock = await lockJoinsBeforeMemberRemoval({
      transport: input.transport,
      chatId: input.chatId,
      steps
    });
    if (!joinLock.ok) {
      steps.push({
        name: 'removeParticipants',
        status: 'skipped',
        message: joinLock.blockedReason
      });
      memberClearance = {
        removedParticipantWids: [],
        failedParticipantRemovals: [],
        participantRemovalSkippedReason: joinLock.blockedReason,
        botIsLastMember: false,
        blockedReason: joinLock.blockedReason
      };
    } else {
      memberClearance = await clearMembersUntilBotIsLast({
        transport: input.transport,
        identityAddresses: input.identityAddresses,
        chatId: input.chatId,
        capabilities,
        botIdentityId,
        steps
      });
    }
  }
  const removedParticipantWids = memberClearance.removedParticipantWids;
  const failedParticipantRemovals = memberClearance.failedParticipantRemovals;
  const participantFetchFailed = memberClearance.participantFetchFailed;
  const participantRemovalSkippedReason = memberClearance.participantRemovalSkippedReason;

  let leaveAcknowledged = false;
  let leaveFailed: string | undefined;
  if (!memberClearance.botIsLastMember) {
    steps.push({
      name: 'leaveGroup',
      status: 'skipped',
      message: memberClearance.blockedReason
    });
  } else if (capabilities?.botIsMember === false) {
    leaveAcknowledged = true;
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

  let communityUnlinked = false;
  let communityUnlinkFailed: string | undefined;
  let communityUnlinkSettled = false;
  if (!leaveAcknowledged) {
    steps.push({
      name: 'unlinkCommunity',
      status: 'skipped',
      message: leaveFailed
        ? 'Bot did not leave, so community unlink was not attempted.'
        : memberClearance.blockedReason,
      ...(linkedParentChatId ? { details: { parentCommunityChatId: linkedParentChatId } } : {})
    });
  } else if (linkedParentChatId && input.skipCommunityUnlinkReason) {
    communityUnlinkSettled = true;
    steps.push({
      name: 'unlinkCommunity',
      status: 'skipped',
      message: input.skipCommunityUnlinkReason,
      details: { parentCommunityChatId: linkedParentChatId }
    });
  } else if (linkedParentChatId) {
    let unlinkedBecauseGroupWasAlreadyGone = false;
    try {
      await input.transport.unlinkCommunityGroup(input.chatId, linkedParentChatId);
      communityUnlinked = true;
      communityUnlinkSettled = true;
    } catch (error) {
      communityUnlinkFailed = errorMessage(error);
      // Leaving as the last member can remove the subgroup before the transport can
      // verify the old link. A still-linked group must not be deleted locally.
      if (await communityLinkCleared(input.transport, input.chatId, linkedParentChatId)) {
        communityUnlinked = true;
        communityUnlinkSettled = true;
        communityUnlinkFailed = undefined;
        unlinkedBecauseGroupWasAlreadyGone = true;
      }
    }
    steps.push({
      name: 'unlinkCommunity',
      status: communityUnlinked ? 'succeeded' : 'failed',
      ...(communityUnlinkFailed
        ? { message: communityUnlinkFailed }
        : unlinkedBecauseGroupWasAlreadyGone
          ? { message: 'Subgroup was already absent from the community after the bot left.' }
          : {}),
      details: { parentCommunityChatId: linkedParentChatId }
    });
  } else {
    communityUnlinkSettled = true;
    steps.push({ name: 'unlinkCommunity', status: 'skipped', message: 'Group is not linked to a parent community.' });
  }

  let chatDeleted = false;
  let chatDeleteFailed: string | undefined;
  let chatDeleteSkippedReason: string | undefined;
  if (!leaveAcknowledged || !communityUnlinkSettled) {
    chatDeleteSkippedReason = !leaveAcknowledged
      ? (leaveFailed
        ? 'Bot did not leave, so local chat deletion was not attempted.'
        : memberClearance.blockedReason)
      : 'Community unlink did not succeed, so local chat deletion was not attempted.';
    steps.push({
      name: 'deleteChat',
      status: 'skipped',
      message: chatDeleteSkippedReason
    });
  } else {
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
  }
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
  } finally {
    releaseJoinRefusal();
  }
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
  liveChatIds: Set<string>,
  parentChatId?: string
): Promise<void> {
  for (const child of result.childResults ?? []) {
    await markDismantledGroupResultLeftForArchiveLineage(groups, child, liveChatIds, result.chatId);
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
      } else {
        try {
          await groups.recordDismantled?.(result.chatId, { chatDeleted: result.chatDeleted === true, ...(parentChatId ? { parentChatId } : {}) });
        } catch (error) {
          result.managementMarkLeftFailed = errorMessage(error);
          result.steps.push({ name: 'managementCleanup', status: 'failed',
            message: 'Dismantling verified in WhatsApp. Recording the terminal state in WABP failed.',
            details: { reason: result.managementMarkLeftFailed, absentFromLiveGroups: true } });
        }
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

async function lockJoinsBeforeMemberRemoval(input: {
  transport: TransportAdapter;
  chatId: string;
  steps: DismantleManagedGroupStep[];
}): Promise<{ ok: true } | { ok: false; blockedReason: string }> {
  try {
    await input.transport.setGroupMembershipApprovalMode(input.chatId, true);
  } catch (error) {
    const message = errorMessage(error);
    input.steps.push({ name: 'lockJoins', status: 'failed', message });
    return {
      ok: false,
      blockedReason: 'Join approval could not be turned on, so members were not removed.'
    };
  }

  const listRequests = input.transport.getGroupMembershipRequests?.bind(input.transport);
  if (!listRequests) {
    const blockedReason = 'Pending join requests could not be listed, so members were not removed.';
    input.steps.push({ name: 'lockJoins', status: 'failed', message: blockedReason });
    return { ok: false, blockedReason };
  }

  let requests: Array<{ wid: string }>;
  try {
    requests = await listRequests(input.chatId);
  } catch (error) {
    const message = errorMessage(error);
    input.steps.push({ name: 'lockJoins', status: 'failed', message });
    return {
      ok: false,
      blockedReason: 'Pending join requests could not be read, so members were not removed.'
    };
  }

  const refusedRequestWids: string[] = [];
  for (const request of requests) {
    const wid = request.wid.trim();
    if (!wid) {
      continue;
    }
    try {
      await input.transport.rejectMembershipRequest(input.chatId, wid);
      refusedRequestWids.push(wid);
    } catch (error) {
      const message = errorMessage(error);
      input.steps.push({
        name: 'lockJoins',
        status: 'failed',
        message,
        details: { membershipApprovalMode: true, refusedRequestWids }
      });
      return {
        ok: false,
        blockedReason: 'A pending join request could not be refused, so members were not removed.'
      };
    }
  }

  input.steps.push({
    name: 'lockJoins',
    status: 'succeeded',
    message: 'Admins must approve new members, and the group administration assistant refuses everyone until dismantle finishes.',
    details: { membershipApprovalMode: true, refusedRequestCount: refusedRequestWids.length }
  });
  return { ok: true };
}

interface MemberClearance {
  removedParticipantWids: string[];
  failedParticipantRemovals: Array<{ wid: string; message: string }>;
  participantFetchFailed?: string;
  participantRemovalSkippedReason?: string;
  botIsLastMember: boolean;
  blockedReason: string;
}

async function clearMembersUntilBotIsLast(input: {
  transport: TransportAdapter;
  identityAddresses: DismantleIdentityAddressResolver;
  chatId: string;
  capabilities: GroupCapabilities | null;
  botIdentityId: string | null;
  steps: DismantleManagedGroupStep[];
}): Promise<MemberClearance> {
  const removedParticipantWids: string[] = [];
  const failedParticipantRemovals: Array<{ wid: string; message: string }> = [];
  const base = { removedParticipantWids, failedParticipantRemovals };

  if (!input.botIdentityId) {
    const participantRemovalSkippedReason = 'Bot identity could not be resolved.';
    input.steps.push({ name: 'removeParticipants', status: 'skipped', message: participantRemovalSkippedReason });
    return {
      ...base,
      participantRemovalSkippedReason,
      botIsLastMember: false,
      blockedReason: 'Bot identity could not be resolved, so later dismantle steps were not attempted.'
    };
  }

  const loaded = await readDismantleParticipants(input.transport, input.chatId);
  if (loaded.failed) {
    input.steps.push({ name: 'fetchParticipants', status: 'failed', message: loaded.failed });
    input.steps.push({ name: 'removeParticipants', status: 'skipped', message: 'Participant fetch failed.' });
    return {
      ...base,
      participantFetchFailed: loaded.failed,
      botIsLastMember: false,
      blockedReason: 'Participant list could not be read, so later dismantle steps were not attempted.'
    };
  }
  input.steps.push({
    name: 'fetchParticipants',
    status: 'succeeded',
    details: { count: loaded.participants.length }
  });

  const canRemove = canRemoveParticipants(input.capabilities);
  for (const participant of loaded.participants) {
    const classified = await classifyDismantleParticipant(
      input.identityAddresses,
      participant.wid ?? '',
      input.botIdentityId
    );
    if (classified.kind === 'bot') {
      continue;
    }
    if (classified.kind === 'unresolved') {
      failedParticipantRemovals.push({ wid: classified.wid, message: classified.message });
      continue;
    }
    if (!canRemove) {
      failedParticipantRemovals.push({ wid: classified.wid, message: 'Bot cannot remove group members.' });
      continue;
    }
    try {
      await input.transport.removeParticipant(input.chatId, classified.wid);
      removedParticipantWids.push(classified.wid);
    } catch (error) {
      failedParticipantRemovals.push({ wid: classified.wid, message: errorMessage(error) });
    }
  }

  if (failedParticipantRemovals.length > 0) {
    pushParticipantRemovalStep(input.steps, removedParticipantWids.length, failedParticipantRemovals.length, 'failed');
    return {
      ...base,
      botIsLastMember: false,
      blockedReason: 'Participant removal did not finish, so the bot was not left alone on the group.'
    };
  }

  const confirmed = await readDismantleParticipants(input.transport, input.chatId);
  if (confirmed.failed) {
    input.steps.push({
      name: 'fetchParticipants',
      status: 'failed',
      message: confirmed.failed,
      details: { purpose: 'confirmBotIsLastMember' }
    });
    pushParticipantRemovalStep(input.steps, removedParticipantWids.length, 0, 'failed');
    return {
      ...base,
      participantFetchFailed: confirmed.failed,
      botIsLastMember: false,
      blockedReason: 'Participant list could not be read, so later dismantle steps were not attempted.'
    };
  }

  let sawBot = false;
  for (const participant of confirmed.participants) {
    const classified = await classifyDismantleParticipant(
      input.identityAddresses,
      participant.wid ?? '',
      input.botIdentityId
    );
    if (classified.kind === 'bot') {
      sawBot = true;
      continue;
    }
    failedParticipantRemovals.push(classified.kind === 'unresolved'
      ? { wid: classified.wid, message: classified.message }
      : { wid: classified.wid, message: 'Participant remained after removal.' });
  }

  if (failedParticipantRemovals.length > 0) {
    pushParticipantRemovalStep(input.steps, removedParticipantWids.length, failedParticipantRemovals.length, 'remained');
    input.steps.push({
      name: 'fetchParticipants',
      status: 'failed',
      message: 'Another member is still on the group.',
      details: { purpose: 'confirmBotIsLastMember', count: confirmed.participants.length }
    });
    return {
      ...base,
      botIsLastMember: false,
      blockedReason: 'Another member is still on the group, so leave, community unlink, and local deletion were not attempted.'
    };
  }

  const botAlreadyGone = input.capabilities?.botIsMember === false;
  if (!sawBot && !(botAlreadyGone && confirmed.participants.length === 0)) {
    pushParticipantRemovalStep(input.steps, removedParticipantWids.length, 0, 'failed');
    input.steps.push({
      name: 'fetchParticipants',
      status: 'failed',
      message: 'Bot was not observed as the last remaining member.',
      details: { purpose: 'confirmBotIsLastMember', count: confirmed.participants.length }
    });
    return {
      ...base,
      botIsLastMember: false,
      blockedReason: 'Bot was not observed as the last remaining member, so later dismantle steps were not attempted.'
    };
  }

  pushParticipantRemovalStep(input.steps, removedParticipantWids.length, 0, 'failed');
  input.steps.push({
    name: 'fetchParticipants',
    status: 'succeeded',
    details: { purpose: 'confirmBotIsLastMember', count: confirmed.participants.length }
  });
  return {
    ...base,
    botIsLastMember: true,
    blockedReason: 'Bot is the sole remaining member.'
  };
}

async function communityLinkCleared(
  transport: Pick<TransportAdapter, 'getGroupMetadataSnapshot'>,
  chatId: string,
  parentChatId: string
): Promise<boolean> {
  try {
    const metadata = await transport.getGroupMetadataSnapshot(chatId);
    const linkedParent = metadata.linkedParent && metadata.linkedParent !== chatId
      ? metadata.linkedParent
      : undefined;
    return linkedParent !== parentChatId;
  } catch (error) {
    return isTransportGroupNotFoundError(error);
  }
}

async function readDismantleParticipants(
  transport: Pick<TransportAdapter, 'getGroupParticipants'>,
  chatId: string
): Promise<{ participants: GroupParticipant[]; failed?: string }> {
  try {
    return { participants: await transport.getGroupParticipants(chatId) };
  } catch (error) {
    return { participants: [], failed: errorMessage(error) };
  }
}

async function classifyDismantleParticipant(
  identityAddresses: DismantleIdentityAddressResolver,
  participantWid: string,
  botIdentityId: string
): Promise<
  | { kind: 'bot' }
  | { kind: 'other'; wid: string }
  | { kind: 'unresolved'; wid: string; message: string }
> {
  const wid = participantWid.trim();
  if (!wid) {
    return { kind: 'unresolved', wid: '', message: 'Participant wid is missing.' };
  }
  try {
    const identityId = (await identityAddresses.resolveStableIdentity(wid)).identityId;
    return identityId === botIdentityId ? { kind: 'bot' } : { kind: 'other', wid };
  } catch (error) {
    return {
      kind: 'unresolved',
      wid,
      message: `Authoritative identity resolution failed: ${errorMessage(error)}`
    };
  }
}

function pushParticipantRemovalStep(
  steps: DismantleManagedGroupStep[],
  removedCount: number,
  failedCount: number,
  failureKind: 'failed' | 'remained'
): void {
  steps.push({
    name: 'removeParticipants',
    status: participantRemovalStatus(removedCount, failedCount),
    details: { removedCount, failedCount },
    ...(failedCount
      ? {
          message: failureKind === 'remained'
            ? `${failedCount} participant(s) remained after removal.`
            : `${failedCount} participant removal(s) failed.`
        }
      : {})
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
