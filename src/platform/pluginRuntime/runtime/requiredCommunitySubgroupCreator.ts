import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import type { IdentityAddressService } from '../../identity/identityAddressService';
import {
  TransportCommunityLinkPreconditionError,
  type TransportCommunityLinkPreconditionReason
} from '../../transport/transportErrors';
import type {
  CreatedGroup,
  CreatedGroupParticipantResult,
  RequiredGroupCreatorAddResult,
  TransportAdapter
} from '../../transport/transportTypes';

type CreatorTransport = Pick<
  TransportAdapter,
  | 'addRequiredGroupCreatorOnce'
  | 'claimRequiredGroupCreatorAdd'
  | 'clearCommunityPendingInviteV4Participants'
  | 'getGroupParticipants'
  | 'linkCommunityGroup'
>;

type CreatorIdentityAddresses = Pick<IdentityAddressService, 'resolveStableIdentity'>;

export type RequiredCommunitySubgroupCreatorReconciliation = {
  status: 'present';
  identityId: string;
  created: CreatedGroup;
  message: string;
} | {
  status: 'blocked';
  identityId: string;
  created: CreatedGroup;
  preconditionReason: TransportCommunityLinkPreconditionReason;
  message: string;
};

interface RequiredCreatorTarget {
  identityId: string;
  sourceWid: string;
}

interface RequiredCreatorObservation {
  readable: boolean;
  present: boolean;
  error?: string | undefined;
}

export function requiredCreatorAddIdempotencyKey(
  childChatId: string,
  creatorIdentityId: string
): string {
  const digest = createHash('sha256')
    .update(childChatId.trim())
    .update('\0')
    .update(creatorIdentityId.trim())
    .digest('hex');
  return `community-subgroup-required-creator:v1:${digest}`;
}

export async function reconcileRequiredCommunitySubgroupCreator(
  transport: CreatorTransport,
  identityAddresses: CreatorIdentityAddresses,
  created: CreatedGroup,
  creatorWid: string
): Promise<RequiredCommunitySubgroupCreatorReconciliation> {
  const target = await requiredCreatorTarget(identityAddresses, creatorWid);
  const outcomeKey = await requiredCreatorOutcomeKey(identityAddresses, created.participants, target);
  const initial = await observeRequiredCreator(
    transport,
    identityAddresses,
    created.chatId,
    target,
    1,
    0
  );
  if (!initial.readable) {
    return blockedCreator(target, created, 'creator_membership_unreadable',
      `Required creator membership for ${creatorWid} could not be read before community linking` +
      `${initial.error ? `: ${initial.error}` : '.'}`);
  }
  if (initial.present) {
    return requiredCreatorPresent(created, outcomeKey, target.identityId);
  }

  const persisted = created.participants[outcomeKey];
  if (persisted?.requiredCreatorMembershipStatus === 'direct_add_pending') {
    const manualJoin = withRequiredCreatorOutcome(created, outcomeKey, {
      ...persisted,
      message:
        'Direct creator addition remained absent through a later fresh membership read; manual join is now required.',
      isInviteV4Sent: false,
      requiredCreatorMembershipStatus: 'manual_join_pending'
    });
    return blockedCreator(
      target,
      manualJoin,
      'creator_action_required',
      `Required creator ${creatorWid} is still absent after an acknowledged direct add and must join the preserved subgroup manually.`
    );
  }
  if (persisted?.requiredCreatorMembershipStatus === 'invite_pending') {
    return blockedCreator(
      target,
      created,
      'invite_pending',
      `Required creator ${creatorWid} has a pending private group invitation and is not a member yet.`
    );
  }
  if (persisted?.requiredCreatorMembershipStatus === 'membership_confirmed') {
    const manualJoin = withRequiredCreatorOutcome(created, outcomeKey, {
      ...persisted,
      message: 'Previously confirmed creator membership is absent from a later fresh read; manual rejoin is required.',
      isInviteV4Sent: false,
      requiredCreatorMembershipStatus: 'manual_join_pending'
    });
    return blockedCreator(
      target,
      manualJoin,
      'creator_action_required',
      `Required creator ${creatorWid} is no longer present and must rejoin the preserved subgroup before community linking can continue.`
    );
  }
  if (persisted?.requiredCreatorMembershipStatus === 'manual_join_pending') {
    return blockedCreator(
      target,
      created,
      'creator_action_required',
      `Required creator ${creatorWid} is absent and must join the preserved subgroup before community linking can continue.`
    );
  }

  const createMissing = withRequiredCreatorOutcome(created, outcomeKey, {
    ...persisted,
    message: persisted?.message ?? 'Initiating creator is absent from fresh standalone-group metadata.',
    isGroupCreator: false,
    isInviteV4Sent: false,
    requiredCreatorMembershipStatus: 'initial_create_missing'
  });
  const idempotencyKey = requiredCreatorAddIdempotencyKey(created.chatId, target.identityId);
  let addResult: RequiredGroupCreatorAddResult;
  try {
    const claim = await transport.claimRequiredGroupCreatorAdd(
      created.chatId,
      creatorWid,
      idempotencyKey
    );
    if (claim.status === 'outcome_ambiguous') {
      addResult = {
        participantWid: creatorWid,
        status: 'outcome_ambiguous',
        message: claim.message,
        isInviteV4Sent: false,
        replayed: true
      };
    } else if (claim.status === 'completed') {
      // A completed receipt may represent an invite sent before a process
      // crash. Never clear pending V4 after replaying that receipt.
      addResult = claim.result;
    } else {
      try {
        await transport.clearCommunityPendingInviteV4Participants(created.chatId, [creatorWid]);
      } catch (error) {
        const manualJoin = withRequiredCreatorOutcome(createMissing, outcomeKey, {
          ...createMissing.participants[outcomeKey],
          message: `Exact pending creator add could not be cleared: ${errorMessage(error)}`,
          isGroupCreator: false,
          isInviteV4Sent: false,
          requiredCreatorMembershipStatus: 'manual_join_pending'
        });
        return blockedCreator(
          target,
          manualJoin,
          'creator_action_required',
          `Required creator ${creatorWid} is absent, and the exact pending creator add could not be cleared before reconciliation: ${errorMessage(error)}`
        );
      }
      addResult = await transport.addRequiredGroupCreatorOnce(
        created.chatId,
        creatorWid,
        idempotencyKey,
        claim.claimToken
      );
    }
  } catch (error) {
    const failed = withRequiredCreatorOutcome(createMissing, outcomeKey, {
      ...failedParticipantResult(error),
      requiredCreatorMembershipStatus: 'manual_join_pending'
    });
    return blockedCreator(
      target,
      failed,
      'creator_action_required',
      `Required creator ${creatorWid} could not be reconciled through the durable provider operation: ${errorMessage(error)}`
    );
  }

  if (addResult.status === 'action_required' || addResult.status === 'outcome_ambiguous') {
    const manualJoin = withRequiredCreatorOutcome(createMissing, outcomeKey, {
      ...createdParticipantResultFromRequiredAdd(addResult),
      requiredCreatorMembershipStatus: 'manual_join_pending'
    });
    return blockedCreator(
      target,
      manualJoin,
      'creator_action_required',
      addResult.status === 'outcome_ambiguous'
        ? `The one permitted creator add/invite attempt has an ambiguous provider outcome; ${creatorWid} must join the preserved subgroup manually.`
        : `Required creator ${creatorWid} could not be directly added or privately invited and must join the preserved subgroup manually.`
    );
  }

  const updated = withRequiredCreatorOutcome(createMissing, outcomeKey, {
    ...createdParticipantResultFromRequiredAdd(addResult),
    requiredCreatorMembershipStatus: addResult.status === 'invited'
      ? 'invite_pending'
      : 'direct_add_pending'
  });
  if (addResult.status === 'invited') {
    return blockedCreator(
      target,
      updated,
      'invite_pending',
      `Required creator ${creatorWid} received a private group invitation and is not a member yet.`
    );
  }

  const final = await observeRequiredCreator(
    transport,
    identityAddresses,
    created.chatId,
    target,
    6,
    500
  );
  if (final.present) {
    return requiredCreatorPresent(updated, outcomeKey, target.identityId);
  }
  return blockedCreator(
    target,
    updated,
    final.readable ? 'creator_membership_pending' : 'creator_membership_unreadable',
    final.readable
      ? `Required creator ${creatorWid} was submitted for addition, but fresh metadata has not confirmed membership yet.`
      : `Required creator membership for ${creatorWid} could not be verified after addition` +
        `${final.error ? `: ${final.error}` : '.'}`
  );
}

export async function verifyRequiredCommunitySubgroupCreator(
  transport: Pick<TransportAdapter, 'getGroupParticipants'>,
  identityAddresses: CreatorIdentityAddresses,
  created: CreatedGroup,
  creatorWid: string
): Promise<RequiredCommunitySubgroupCreatorReconciliation> {
  const target = await requiredCreatorTarget(identityAddresses, creatorWid);
  const outcomeKey = await requiredCreatorOutcomeKey(identityAddresses, created.participants, target);
  const observation = await observeRequiredCreator(
    transport,
    identityAddresses,
    created.chatId,
    target,
    1,
    0
  );
  if (!observation.readable) {
    return blockedCreator(
      target,
      created,
      'creator_membership_unreadable',
      `Required creator membership for ${creatorWid} could not be read before community linking` +
      `${observation.error ? `: ${observation.error}` : '.'}`
    );
  }
  if (!observation.present) {
    return blockedCreator(
      target,
      created,
      created.participants[outcomeKey]?.requiredCreatorMembershipStatus === 'invite_pending'
        ? 'invite_pending'
        : 'creator_action_required',
      `Required creator ${creatorWid} is absent; community linking remains paused.`
    );
  }
  return requiredCreatorPresent(created, outcomeKey, target.identityId);
}

export async function reconcileAndLinkRequiredCommunitySubgroupCreator(input: {
  transport: CreatorTransport;
  identityAddresses: CreatorIdentityAddresses;
  created: CreatedGroup;
  creatorWid: string;
  parentCommunityWid: string;
  checkpoint(created: CreatedGroup): Promise<void>;
}): Promise<{ created: CreatedGroup; creatorIdentityId: string }> {
  const reconciliation = await reconcileRequiredCommunitySubgroupCreator(
    input.transport,
    input.identityAddresses,
    input.created,
    input.creatorWid
  );
  await input.checkpoint(reconciliation.created);
  if (reconciliation.status === 'blocked') {
    throw new TransportCommunityLinkPreconditionError(
      reconciliation.created.chatId,
      input.parentCommunityWid,
      reconciliation.preconditionReason,
      reconciliation.message
    );
  }
  await input.transport.linkCommunityGroup(
    reconciliation.created.chatId,
    input.parentCommunityWid,
    [input.creatorWid],
    []
  );
  return {
    created: reconciliation.created,
    creatorIdentityId: reconciliation.identityId
  };
}

function blockedCreator(
  target: RequiredCreatorTarget,
  created: CreatedGroup,
  preconditionReason: TransportCommunityLinkPreconditionReason,
  message: string
): RequiredCommunitySubgroupCreatorReconciliation {
  return {
    status: 'blocked',
    identityId: target.identityId,
    created,
    preconditionReason,
    message
  };
}

async function requiredCreatorTarget(
  identityAddresses: CreatorIdentityAddresses,
  creatorWid: string
): Promise<RequiredCreatorTarget> {
  const sourceWid = creatorWid.trim();
  if (!sourceWid) {
    throw new Error('Authoritative subgroup creator identity is unavailable.');
  }
  const identity = await identityAddresses.resolveStableIdentity(sourceWid);
  return { identityId: identity.identityId, sourceWid };
}

function requiredCreatorPresent(
  created: CreatedGroup,
  outcomeKey: string,
  identityId: string
): RequiredCommunitySubgroupCreatorReconciliation {
  return {
    status: 'present',
    identityId,
    created: withRequiredCreatorOutcome(created, outcomeKey, {
      statusCode: 200,
      message: 'Initiating creator membership confirmed by fresh group metadata.',
      isGroupCreator: false,
      isInviteV4Sent: false,
      requiredCreatorMembershipStatus: 'membership_confirmed'
    }),
    message: 'Required creator membership is present.'
  };
}

function withRequiredCreatorOutcome(
  created: CreatedGroup,
  outcomeKey: string,
  outcome: CreatedGroupParticipantResult
): CreatedGroup {
  return {
    ...created,
    participants: { ...created.participants, [outcomeKey]: outcome }
  };
}

async function requiredCreatorOutcomeKey(
  identityAddresses: CreatorIdentityAddresses,
  participants: CreatedGroup['participants'],
  target: RequiredCreatorTarget
): Promise<string> {
  for (const participantWid of Object.keys(participants)) {
    try {
      if ((await identityAddresses.resolveStableIdentity(participantWid)).identityId === target.identityId) {
        return participantWid;
      }
    } catch {
      // An unresolved outcome cannot be assumed to represent the creator.
    }
  }
  return target.sourceWid;
}

async function observeRequiredCreator(
  transport: Pick<TransportAdapter, 'getGroupParticipants'>,
  identityAddresses: CreatorIdentityAddresses,
  chatId: string,
  target: RequiredCreatorTarget,
  attempts: number,
  delayMs: number
): Promise<RequiredCreatorObservation> {
  let readable = false;
  let lastError: string | undefined;
  for (let attempt = 0; attempt < attempts; attempt += 1) {
    if (attempt > 0) {
      await sleep(delayMs);
    }
    try {
      const participants = await transport.getGroupParticipants(chatId);
      readable = true;
      for (const participant of participants) {
        try {
          if ((await identityAddresses.resolveStableIdentity(participant.wid)).identityId === target.identityId) {
            return { readable: true, present: true };
          }
        } catch {
          // Unknown participant identities are irrelevant to the exact creator.
        }
      }
    } catch (error) {
      lastError = errorMessage(error);
    }
  }
  return { readable, present: false, ...(lastError ? { error: lastError } : {}) };
}

function createdParticipantResultFromRequiredAdd(
  result: RequiredGroupCreatorAddResult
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
    message: errorMessage(error),
    isGroupCreator: false,
    isInviteV4Sent: false
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
