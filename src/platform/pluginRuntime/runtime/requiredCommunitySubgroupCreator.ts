import { createHash } from 'node:crypto';
import { setTimeout as sleep } from 'node:timers/promises';
import {
  GroupParticipantIdentityCorrelationError,
  type GroupParticipantIdentityEvidence
} from '../../identity/groupParticipantIdentityEvidence';
import type { IdentityAddressService } from '../../identity/identityAddressService';
import {
  TransportCommunityLinkPreconditionError,
  type TransportCommunityLinkPreconditionReason
} from '../../transport/transportErrors';
import type {
  CreatedGroupParticipantResult,
  ManagedCommunitySubgroup,
  RequiredCreatorBinding,
  RequiredGroupCreatorAddClaim,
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

type CreatorIdentityAddresses = Pick<
  IdentityAddressService,
  | 'correlateGroupParticipantEvidence'
  | 'resolveGroupParticipantEvidenceByIdentityId'
>;

export type RequiredCommunitySubgroupCreatorReconciliation = {
  status: 'present';
  created: ManagedCommunitySubgroup;
  message: string;
} | {
  status: 'blocked';
  created: ManagedCommunitySubgroup;
  preconditionReason: TransportCommunityLinkPreconditionReason;
  message: string;
};

interface RequiredCreatorTarget {
  binding: RequiredCreatorBinding;
  evidence: GroupParticipantIdentityEvidence;
}

interface RequiredCreatorObservation {
  readable: boolean;
  present: boolean;
  error?: string | undefined;
}

type CreatorMembershipStatus = NonNullable<
  CreatedGroupParticipantResult['requiredCreatorMembershipStatus']
>;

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
  created: ManagedCommunitySubgroup
): Promise<RequiredCommunitySubgroupCreatorReconciliation> {
  const target = await requiredCreatorTarget(identityAddresses, created.requiredCreator);
  created = { ...created, requiredCreator: target.binding };
  const outcomeKey = target.binding.participantWid;
  const initial = await observeRequiredCreator(
    transport,
    identityAddresses,
    created.chatId,
    target,
    1,
    0
  );
  if (!initial.readable) {
    return blockedCreator(
      target,
      created,
      'creator_membership_unreadable',
      `Required creator membership for ${target.binding.identityId} could not be read before community linking` +
      `${initial.error ? `: ${initial.error}` : '.'}`
    );
  }
  if (initial.present) {
    return requiredCreatorPresent(created, outcomeKey, target.binding);
  }

  const persisted = created.participants[outcomeKey];
  const createMissing = withRequiredCreatorOutcome(created, outcomeKey, {
    ...persisted,
    message: persisted?.message ?? 'Initiating creator is absent from fresh standalone-group metadata.',
    isGroupCreator: false,
    isInviteV4Sent: false,
    requiredCreatorMembershipStatus: persisted?.requiredCreatorMembershipStatus ?? 'initial_create_missing'
  });
  const persistedStatus = createMissing.participants[outcomeKey]!.requiredCreatorMembershipStatus!;
  const idempotencyKey = requiredCreatorAddIdempotencyKey(
    created.chatId,
    target.binding.identityId
  );
  const claimMode = persistedStatus === 'initial_create_missing'
    ? 'create_or_rearm'
    : 'rearm_existing_only';

  let claim: RequiredGroupCreatorAddClaim;
  try {
    claim = await transport.claimRequiredGroupCreatorAdd(
      created.chatId,
      target.evidence,
      idempotencyKey,
      claimMode
    );
  } catch (error) {
    const technical = technicalCreatorOutcome(
      createMissing,
      outcomeKey,
      `Required creator receipt inspection failed: ${errorMessage(error)}`
    );
    return blockedCreator(
      target,
      technical,
      'creator_membership_pending',
      `Required creator receipt inspection failed before reconciliation: ${errorMessage(error)}`
    );
  }

  if (claim.status === 'absent') {
    return blockedFromPersistedStatus(target, createMissing, outcomeKey, persistedStatus);
  }
  try {
    validateClaimPrincipal(identityAddresses, target, claim);
  } catch (error) {
    const technical = technicalCreatorOutcome(
      createMissing,
      outcomeKey,
      `Required creator receipt identity validation failed: ${errorMessage(error)}`
    );
    return blockedCreator(
      target,
      technical,
      'creator_membership_pending',
      `Required creator receipt identity validation failed before provider mutation: ${errorMessage(error)}`
    );
  }

  if (claim.status === 'executing_ambiguous') {
    return blockedWithStatus(
      target,
      createMissing,
      outcomeKey,
      'outcome_ambiguous',
      claim.message,
      'creator_action_required',
      'The one permitted creator membership operation crossed its execution fence, but its outcome is unknown. It will not be submitted again.'
    );
  }

  let addResult: RequiredGroupCreatorAddResult;
  if (claim.status === 'completed') {
    addResult = claim.result;
  } else {
    try {
      await transport.clearCommunityPendingInviteV4Participants(created.chatId, [target.evidence]);
    } catch (error) {
      const technical = technicalCreatorOutcome(
        createMissing,
        outcomeKey,
        `Exact pending creator add could not be cleared: ${errorMessage(error)}`
      );
      return blockedCreator(
        target,
        technical,
        'creator_membership_pending',
        `Required creator pending-invite reconciliation failed before provider execution: ${errorMessage(error)}`
      );
    }
    try {
      addResult = await transport.addRequiredGroupCreatorOnce(
        created.chatId,
        target.binding.identityId,
        claim.providerWid,
        idempotencyKey,
        claim.claimToken
      );
    } catch (error) {
      const technical = technicalCreatorOutcome(
        createMissing,
        outcomeKey,
        `Required creator provider execution could not be read: ${errorMessage(error)}`
      );
      return blockedCreator(
        target,
        technical,
        'creator_membership_pending',
        `Required creator provider execution requires durable receipt reconciliation: ${errorMessage(error)}`
      );
    }
  }

  try {
    validateAddResultPrincipal(identityAddresses, target, claim, addResult);
  } catch (error) {
    const technical = technicalCreatorOutcome(
      createMissing,
      outcomeKey,
      `Required creator provider result identity validation failed: ${errorMessage(error)}`
    );
    return blockedCreator(
      target,
      technical,
      'creator_membership_pending',
      `Required creator provider result identity validation failed: ${errorMessage(error)}`
    );
  }

  if (addResult.status === 'outcome_ambiguous') {
    return blockedWithStatus(
      target,
      createMissing,
      outcomeKey,
      'outcome_ambiguous',
      addResult.message,
      'creator_action_required',
      'The one permitted creator membership operation has an ambiguous provider outcome. It will not be submitted again.',
      false,
      addResult.statusCode
    );
  }
  if (addResult.status === 'action_required') {
    let status: CreatorMembershipStatus;
    if (
      addResult.actionReason === 'privacy_restriction'
      && addResult.inviteDeliveryStatus === 'failed_before_send'
    ) {
      status = 'privacy_action_required';
    } else if (
      addResult.actionReason === 'privacy_restriction'
      && addResult.inviteDeliveryStatus === 'outcome_uncertain'
    ) {
      status = 'privacy_invite_delivery_uncertain';
    } else if (
      addResult.actionReason === 'provider_rejection'
      && addResult.inviteDeliveryStatus === undefined
    ) {
      status = 'provider_rejection';
    } else {
      const technical = technicalCreatorOutcome(
        createMissing,
        outcomeKey,
        'Provider returned contradictory structured creator action evidence.'
      );
      return blockedCreator(
        target,
        technical,
        'creator_membership_pending',
        'Required creator provider action evidence is contradictory and requires receipt reconciliation.'
      );
    }
    return blockedWithStatus(
      target,
      createMissing,
      outcomeKey,
      status,
      addResult.message,
      'creator_action_required',
      status === 'privacy_action_required'
        ? 'WhatsApp confirmed a creator privacy restriction and proved that the native invite failed before send.'
        : status === 'privacy_invite_delivery_uncertain'
          ? 'WhatsApp confirmed a creator privacy restriction, but native invite delivery is uncertain.'
          : 'WhatsApp rejected the creator membership operation without identifying a privacy restriction.',
      false,
      addResult.statusCode
    );
  }
  if (addResult.status === 'invited') {
    if (
      addResult.actionReason !== 'privacy_restriction'
      || !addResult.isInviteV4Sent
      || addResult.inviteDeliveryStatus !== 'sent'
    ) {
      const technical = technicalCreatorOutcome(
        createMissing,
        outcomeKey,
        'Provider returned invited without a confirmed native group-invite delivery.'
      );
      return blockedCreator(
        target,
        technical,
        'creator_membership_pending',
        'Required creator native group-invite delivery returned contradictory provider evidence.'
      );
    }
    return blockedWithStatus(
      target,
      createMissing,
      outcomeKey,
      'invite_pending',
      addResult.message,
      'invite_pending',
      'WhatsApp sent the required creator a native group invitation; membership is pending acceptance.',
      true,
      addResult.statusCode
    );
  }

  const updated = withRequiredCreatorOutcome(createMissing, outcomeKey, {
    ...createdParticipantResultFromRequiredAdd(addResult),
    requiredCreatorMembershipStatus: addResult.replayed
      ? 'direct_add_not_observed'
      : 'direct_add_pending'
  });
  if (addResult.replayed) {
    return blockedCreator(
      target,
      updated,
      'creator_action_required',
      'WhatsApp previously acknowledged the direct creator addition, but fresh membership metadata still does not show the creator.'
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
    return requiredCreatorPresent(updated, outcomeKey, target.binding);
  }
  return blockedCreator(
    target,
    updated,
    final.readable ? 'creator_membership_pending' : 'creator_membership_unreadable',
    final.readable
      ? 'WhatsApp acknowledged the direct creator addition, but fresh metadata has not confirmed membership yet.'
      : `Required creator membership could not be verified after direct addition${final.error ? `: ${final.error}` : '.'}`
  );
}

export async function verifyRequiredCommunitySubgroupCreator(
  transport: Pick<TransportAdapter, 'getGroupParticipants'>,
  identityAddresses: CreatorIdentityAddresses,
  created: ManagedCommunitySubgroup
): Promise<RequiredCommunitySubgroupCreatorReconciliation> {
  const target = await requiredCreatorTarget(identityAddresses, created.requiredCreator);
  created = { ...created, requiredCreator: target.binding };
  const outcomeKey = target.binding.participantWid;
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
      `Required creator membership could not be read before community linking` +
      `${observation.error ? `: ${observation.error}` : '.'}`
    );
  }
  if (observation.present) {
    return requiredCreatorPresent(created, outcomeKey, target.binding);
  }
  return blockedFromPersistedStatus(
    target,
    created,
    outcomeKey,
    created.participants[outcomeKey]?.requiredCreatorMembershipStatus ?? 'initial_create_missing'
  );
}

export async function reconcileAndLinkRequiredCommunitySubgroupCreator(input: {
  transport: CreatorTransport;
  identityAddresses: CreatorIdentityAddresses;
  created: ManagedCommunitySubgroup;
  parentCommunityWid: string;
  checkpoint(created: ManagedCommunitySubgroup): Promise<void>;
}): Promise<{ created: ManagedCommunitySubgroup }> {
  const reconciliation = await reconcileRequiredCommunitySubgroupCreator(
    input.transport,
    input.identityAddresses,
    input.created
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
  const evidence = await input.identityAddresses.resolveGroupParticipantEvidenceByIdentityId(
    reconciliation.created.requiredCreator.identityId
  );
  input.identityAddresses.correlateGroupParticipantEvidence(
    [evidence],
    { jid: reconciliation.created.requiredCreator.participantWid }
  );
  await input.transport.linkCommunityGroup(
    reconciliation.created.chatId,
    input.parentCommunityWid,
    [evidence],
    [],
    { mutationPolicy: 'verify_only' }
  );
  return {
    created: {
      ...reconciliation.created,
      requiredCreator: {
        ...reconciliation.created.requiredCreator,
        evidenceDigest: evidence.evidenceDigest
      }
    }
  };
}

function blockedCreator(
  target: RequiredCreatorTarget,
  created: ManagedCommunitySubgroup,
  preconditionReason: TransportCommunityLinkPreconditionReason,
  message: string
): RequiredCommunitySubgroupCreatorReconciliation {
  return {
    status: 'blocked',
    created: { ...created, requiredCreator: target.binding },
    preconditionReason,
    message
  };
}

async function requiredCreatorTarget(
  identityAddresses: CreatorIdentityAddresses,
  requiredCreator: RequiredCreatorBinding
): Promise<RequiredCreatorTarget> {
  const identityId = requiredValue(requiredCreator.identityId, 'required creator identity');
  const participantWid = requiredValue(requiredCreator.participantWid, 'required creator participant WID');
  const evidence = await identityAddresses.resolveGroupParticipantEvidenceByIdentityId(identityId);
  if (evidence.identityId !== identityId) {
    throw new Error(
      `Authoritative creator identity changed from ${identityId} to ${evidence.identityId}.`
    );
  }
  identityAddresses.correlateGroupParticipantEvidence([evidence], { jid: participantWid });
  return {
    evidence,
    binding: {
      identityId,
      participantWid,
      evidenceDigest: evidence.evidenceDigest
    }
  };
}

function requiredCreatorPresent(
  created: ManagedCommunitySubgroup,
  outcomeKey: string,
  requiredCreator: RequiredCreatorBinding
): RequiredCommunitySubgroupCreatorReconciliation {
  return {
    status: 'present',
    created: withRequiredCreatorOutcome({ ...created, requiredCreator }, outcomeKey, {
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
  created: ManagedCommunitySubgroup,
  outcomeKey: string,
  outcome: CreatedGroupParticipantResult
): ManagedCommunitySubgroup {
  const participants = Object.fromEntries(Object.entries(created.participants).map(([wid, participant]) => {
    if (wid === outcomeKey || participant.requiredCreatorMembershipStatus === undefined) {
      return [wid, participant];
    }
    const { requiredCreatorMembershipStatus: _discarded, ...ordinaryParticipant } = participant;
    return [wid, ordinaryParticipant];
  }));
  return {
    ...created,
    participants: { ...participants, [outcomeKey]: outcome }
  };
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
          identityAddresses.correlateGroupParticipantEvidence(
            [target.evidence],
            { jid: participant.wid }
          );
          return { readable: true, present: true };
        } catch (error) {
          if (
            error instanceof GroupParticipantIdentityCorrelationError
            && error.code === 'unknown_alias'
          ) {
            continue;
          }
          return {
            readable: false,
            present: false,
            error: `Authoritative participant identity correlation failed: ${errorMessage(error)}`
          };
        }
      }
    } catch (error) {
      lastError = errorMessage(error);
    }
  }
  return { readable, present: false, ...(lastError ? { error: lastError } : {}) };
}

function validateClaimPrincipal(
  identityAddresses: CreatorIdentityAddresses,
  target: RequiredCreatorTarget,
  claim: Exclude<RequiredGroupCreatorAddClaim, { status: 'absent' }>
): void {
  const claimIdentityId = claim.creatorIdentityId?.trim();
  if (claim.status === 'claimed_pre_execute' && claimIdentityId !== target.binding.identityId) {
    throw new Error('Required creator claim returned a conflicting stable identity.');
  }
  if (claimIdentityId && claimIdentityId !== target.binding.identityId) {
    throw new Error('Required creator receipt belongs to a conflicting stable identity.');
  }
  correlateProviderWid(identityAddresses, target, claim.providerWid);
  if (claim.status === 'completed') {
    const resultIdentityId = claim.result.creatorIdentityId?.trim();
    if (resultIdentityId && resultIdentityId !== target.binding.identityId) {
      throw new Error('Required creator completed result belongs to a conflicting stable identity.');
    }
    if (normalizedOpaqueWid(claim.result.providerWid) !== normalizedOpaqueWid(claim.providerWid)) {
      throw new Error('Required creator completed result changed the frozen provider WID.');
    }
  }
}

function validateAddResultPrincipal(
  identityAddresses: CreatorIdentityAddresses,
  target: RequiredCreatorTarget,
  claim: Exclude<RequiredGroupCreatorAddClaim, { status: 'absent' }>,
  result: RequiredGroupCreatorAddResult
): void {
  if (
    (result.status === 'invited' || result.status === 'action_required')
    && result.providerObservation === undefined
  ) {
    throw new Error(
      'Required creator provider result omitted the actual participant-row identity observation.'
    );
  }
  const identityId = result.creatorIdentityId?.trim();
  if (identityId && identityId !== target.binding.identityId) {
    throw new Error('Required creator provider result returned a conflicting stable identity.');
  }
  correlateProviderWid(identityAddresses, target, result.providerWid);
  if (result.providerObservation !== undefined) {
    identityAddresses.correlateGroupParticipantEvidence(
      [target.evidence],
      result.providerObservation
    );
  }
  if (normalizedOpaqueWid(result.providerWid) !== normalizedOpaqueWid(claim.providerWid)) {
    throw new Error('Required creator provider result changed the frozen provider WID.');
  }
}

function correlateProviderWid(
  identityAddresses: CreatorIdentityAddresses,
  target: RequiredCreatorTarget,
  providerWid: string
): void {
  identityAddresses.correlateGroupParticipantEvidence(
    [target.evidence],
    { jid: requiredValue(providerWid, 'required creator provider WID') }
  );
}

function blockedFromPersistedStatus(
  target: RequiredCreatorTarget,
  created: ManagedCommunitySubgroup,
  outcomeKey: string,
  status: CreatorMembershipStatus
): RequiredCommunitySubgroupCreatorReconciliation {
  switch (status) {
    case 'invite_pending':
      return blockedCreator(
        target,
        created,
        'invite_pending',
        'The required creator has a completed native group invitation and is not a member yet.'
      );
    case 'privacy_action_required':
      return blockedCreator(
        target,
        created,
        'creator_action_required',
        'WhatsApp confirmed that creator group privacy requires manual action.'
      );
    case 'privacy_invite_delivery_uncertain':
      return blockedCreator(
        target,
        created,
        'creator_action_required',
        'WhatsApp confirmed a creator privacy restriction, but native group-invite delivery is uncertain.'
      );
    case 'provider_rejection':
      return blockedCreator(
        target,
        created,
        'creator_action_required',
        'WhatsApp rejected the creator membership operation without identifying a privacy restriction.'
      );
    case 'outcome_ambiguous':
      return blockedCreator(
        target,
        created,
        'creator_action_required',
        'The creator membership provider outcome is ambiguous and will not be submitted again.'
      );
    case 'direct_add_not_observed':
    case 'membership_confirmed': {
      const updated = withRequiredCreatorOutcome(created, outcomeKey, {
        ...created.participants[outcomeKey],
        message: 'Fresh group metadata does not show the creator after an earlier confirmed membership operation.',
        isGroupCreator: false,
        isInviteV4Sent: false,
        requiredCreatorMembershipStatus: 'direct_add_not_observed'
      });
      return blockedCreator(
        target,
        updated,
        'creator_action_required',
        'Fresh group metadata does not show the required creator after an earlier confirmed membership operation.'
      );
    }
    case 'direct_add_pending': {
      const updated = withRequiredCreatorOutcome(created, outcomeKey, {
        ...created.participants[outcomeKey],
        message: 'Fresh group metadata still does not show the creator after the acknowledged direct-add recovery window.',
        isGroupCreator: false,
        isInviteV4Sent: false,
        requiredCreatorMembershipStatus: 'direct_add_not_observed'
      });
      return blockedCreator(
        target,
        updated,
        'creator_action_required',
        'Fresh group metadata does not show the required creator after the acknowledged direct-add recovery window.'
      );
    }
    case 'technical_retry_pending':
    case 'initial_create_missing':
      return blockedCreator(
        target,
        created,
        'creator_membership_pending',
        'Required creator reconciliation remains pending a durable pre-execution receipt.'
      );
  }
}

function technicalCreatorOutcome(
  created: ManagedCommunitySubgroup,
  outcomeKey: string,
  message: string
): ManagedCommunitySubgroup {
  return withRequiredCreatorOutcome(created, outcomeKey, {
    ...created.participants[outcomeKey],
    message,
    isGroupCreator: false,
    isInviteV4Sent: false,
    requiredCreatorMembershipStatus: 'technical_retry_pending'
  });
}

function blockedWithStatus(
  target: RequiredCreatorTarget,
  created: ManagedCommunitySubgroup,
  outcomeKey: string,
  status: CreatorMembershipStatus,
  providerMessage: string | undefined,
  preconditionReason: TransportCommunityLinkPreconditionReason,
  message: string,
  isInviteV4Sent = false,
  statusCode?: number | undefined
): RequiredCommunitySubgroupCreatorReconciliation {
  return blockedCreator(
    target,
    withRequiredCreatorOutcome(created, outcomeKey, {
      ...(statusCode !== undefined ? { statusCode } : {}),
      ...(providerMessage ? { message: providerMessage } : {}),
      isGroupCreator: false,
      isInviteV4Sent,
      requiredCreatorMembershipStatus: status
    }),
    preconditionReason,
    message
  );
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

function requiredValue(value: string, label: string): string {
  const normalized = value.trim();
  if (!normalized) {
    throw new Error(`${label} is required.`);
  }
  return normalized;
}

function normalizedOpaqueWid(value: string): string {
  return requiredValue(value, 'provider WID').toLowerCase();
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
