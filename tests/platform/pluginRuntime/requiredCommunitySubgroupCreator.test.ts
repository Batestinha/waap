import { describe, expect, it, vi } from 'vitest';
import {
  buildGroupParticipantIdentityEvidence,
  GroupParticipantIdentityCorrelationError,
  type GroupParticipantIdentityEvidence,
  type GroupParticipantIdentityObservation
} from '../../../src/platform/identity/groupParticipantIdentityEvidence';
import type { IdentityAddressService } from '../../../src/platform/identity/identityAddressService';
import {
  reconcileRequiredCommunitySubgroupCreator
} from '../../../src/platform/pluginRuntime/runtime/requiredCommunitySubgroupCreator';
import type {
  ManagedCommunitySubgroup,
  RequiredGroupCreatorAddClaim,
  RequiredGroupCreatorAddResult,
  TransportAdapter
} from '../../../src/platform/transport/transportTypes';

const IDENTITY_ID = 'identity-creator';
const PHONE_WID = '351915687167@s.whatsapp.net';
const LEGACY_PHONE_WID = '351915687167@c.us';
const LID_WID = '93467279667268@lid';
const CHAT_ID = '120363499999999999@g.us';

describe('required community subgroup creator reconciliation', () => {
  it('rearms an existing pre-execute receipt despite stale manual state and executes the frozen provider target once', async () => {
    const evidence = creatorEvidence();
    const identities = identityEvidenceService(evidence);
    const claimRequiredGroupCreatorAdd = vi.fn().mockResolvedValue({
      status: 'claimed_pre_execute',
      creatorIdentityId: IDENTITY_ID,
      providerWid: LID_WID,
      claimToken: 'rotated-token'
    } satisfies RequiredGroupCreatorAddClaim);
    const clearCommunityPendingInviteV4Participants = vi.fn().mockResolvedValue({
      childGroupJid: CHAT_ID,
      participants: []
    });
    const addRequiredGroupCreatorOnce = vi.fn().mockResolvedValue({
      creatorIdentityId: IDENTITY_ID,
      providerWid: LID_WID,
      status: 'added',
      isInviteV4Sent: false,
      replayed: false
    } satisfies RequiredGroupCreatorAddResult);
    const getGroupParticipants = vi.fn()
      .mockResolvedValueOnce([])
      .mockResolvedValue([{ wid: LID_WID, isAdmin: false, isSuperAdmin: false }]);
    const transport = creatorTransport({
      claimRequiredGroupCreatorAdd,
      clearCommunityPendingInviteV4Participants,
      addRequiredGroupCreatorOnce,
      getGroupParticipants
    });

    const result = await reconcileRequiredCommunitySubgroupCreator(
      transport,
      identities,
      managedSubgroup('outcome_ambiguous')
    );

    expect(result.status).toBe('present');
    expect(result.created.requiredCreator).toEqual({
      identityId: IDENTITY_ID,
      participantWid: PHONE_WID,
      evidenceDigest: evidence.evidenceDigest
    });
    expect(result.created.participants[PHONE_WID]).toMatchObject({
      requiredCreatorMembershipStatus: 'membership_confirmed'
    });
    expect(claimRequiredGroupCreatorAdd).toHaveBeenCalledWith(
      CHAT_ID,
      evidence,
      expect.stringMatching(/^community-subgroup-required-creator:v1:[a-f0-9]{64}$/),
      'rearm_existing_only'
    );
    expect(clearCommunityPendingInviteV4Participants).toHaveBeenCalledTimes(1);
    expect(clearCommunityPendingInviteV4Participants).toHaveBeenCalledWith(CHAT_ID, [evidence]);
    expect(addRequiredGroupCreatorOnce).toHaveBeenCalledTimes(1);
    expect(addRequiredGroupCreatorOnce).toHaveBeenCalledWith(
      CHAT_ID,
      IDENTITY_ID,
      LID_WID,
      expect.any(String),
      'rotated-token'
    );
  });

  it('fails closed when recovery-only receipt inspection is absent', async () => {
    const evidence = creatorEvidence();
    const claimRequiredGroupCreatorAdd = vi.fn().mockResolvedValue({ status: 'absent' });
    const clearCommunityPendingInviteV4Participants = vi.fn();
    const addRequiredGroupCreatorOnce = vi.fn();
    const result = await reconcileRequiredCommunitySubgroupCreator(
      creatorTransport({
        claimRequiredGroupCreatorAdd,
        clearCommunityPendingInviteV4Participants,
        addRequiredGroupCreatorOnce,
        getGroupParticipants: vi.fn().mockResolvedValue([])
      }),
      identityEvidenceService(evidence),
      managedSubgroup('outcome_ambiguous')
    );

    expect(result).toMatchObject({
      status: 'blocked',
      preconditionReason: 'creator_action_required'
    });
    expect(result.created.participants[PHONE_WID]).toMatchObject({
      requiredCreatorMembershipStatus: 'outcome_ambiguous'
    });
    expect(claimRequiredGroupCreatorAdd).toHaveBeenCalledWith(
      CHAT_ID,
      evidence,
      expect.any(String),
      'rearm_existing_only'
    );
    expect(clearCommunityPendingInviteV4Participants).not.toHaveBeenCalled();
    expect(addRequiredGroupCreatorOnce).not.toHaveBeenCalled();
  });

  it('turns an unobserved acknowledged direct add into read-only action state on recovery', async () => {
    const clearCommunityPendingInviteV4Participants = vi.fn();
    const addRequiredGroupCreatorOnce = vi.fn();
    const result = await reconcileRequiredCommunitySubgroupCreator(
      creatorTransport({
        claimRequiredGroupCreatorAdd: vi.fn().mockResolvedValue({ status: 'absent' }),
        clearCommunityPendingInviteV4Participants,
        addRequiredGroupCreatorOnce,
        getGroupParticipants: vi.fn().mockResolvedValue([])
      }),
      identityEvidenceService(creatorEvidence()),
      managedSubgroup('direct_add_pending')
    );

    expect(result).toMatchObject({
      status: 'blocked',
      preconditionReason: 'creator_action_required'
    });
    expect(result.created.participants[PHONE_WID]).toMatchObject({
      requiredCreatorMembershipStatus: 'direct_add_not_observed'
    });
    expect(clearCommunityPendingInviteV4Participants).not.toHaveBeenCalled();
    expect(addRequiredGroupCreatorOnce).not.toHaveBeenCalled();
  });

  it('reclassifies receipt inspection failures as retryable technical state without a manual-action result', async () => {
    const evidence = creatorEvidence();
    const result = await reconcileRequiredCommunitySubgroupCreator(
      creatorTransport({
        claimRequiredGroupCreatorAdd: vi.fn().mockRejectedValue(new Error('receipt unavailable')),
        getGroupParticipants: vi.fn().mockResolvedValue([])
      }),
      identityEvidenceService(evidence),
      managedSubgroup('outcome_ambiguous')
    );

    expect(result).toMatchObject({
      status: 'blocked',
      preconditionReason: 'creator_membership_pending'
    });
    expect(result.created.participants[PHONE_WID]).toMatchObject({
      requiredCreatorMembershipStatus: 'technical_retry_pending',
      message: expect.stringContaining('receipt unavailable')
    });
  });

  it('treats contradictory IAS observations as unreadable and never creates a receipt or mutates membership', async () => {
    const evidence = creatorEvidence();
    const base = identityEvidenceService(evidence);
    const identities = {
      ...base,
      correlateGroupParticipantEvidence: vi.fn((values, observation) => {
        if (observation.jid === '111111111111111@s.whatsapp.net') {
          throw new GroupParticipantIdentityCorrelationError(
            'contradictory_aliases',
            'provider supplied contradictory PN/LID evidence'
          );
        }
        return base.correlateGroupParticipantEvidence(values, observation);
      })
    } satisfies CreatorIdentityService;
    const claimRequiredGroupCreatorAdd = vi.fn();
    const clearCommunityPendingInviteV4Participants = vi.fn();
    const addRequiredGroupCreatorOnce = vi.fn();

    const result = await reconcileRequiredCommunitySubgroupCreator(
      creatorTransport({
        claimRequiredGroupCreatorAdd,
        clearCommunityPendingInviteV4Participants,
        addRequiredGroupCreatorOnce,
        getGroupParticipants: vi.fn().mockResolvedValue([{
          wid: '111111111111111@s.whatsapp.net',
          isAdmin: false,
          isSuperAdmin: false
        }])
      }),
      identities,
      managedSubgroup('initial_create_missing')
    );

    expect(result).toMatchObject({
      status: 'blocked',
      preconditionReason: 'creator_membership_unreadable',
      message: expect.stringContaining('contradictory PN/LID evidence')
    });
    expect(claimRequiredGroupCreatorAdd).not.toHaveBeenCalled();
    expect(clearCommunityPendingInviteV4Participants).not.toHaveBeenCalled();
    expect(addRequiredGroupCreatorOnce).not.toHaveBeenCalled();
  });

  it('treats an uncorrelated provider add-row observation as technical and emits no privacy state', async () => {
    const evidence = creatorEvidence();
    const result = await reconcileRequiredCommunitySubgroupCreator(
      creatorTransport({
        getGroupParticipants: vi.fn().mockResolvedValue([]),
        claimRequiredGroupCreatorAdd: vi.fn().mockResolvedValue({
          status: 'completed',
          creatorIdentityId: IDENTITY_ID,
          providerWid: LID_WID,
          result: {
            creatorIdentityId: IDENTITY_ID,
            providerWid: LID_WID,
            providerObservation: {
              jid: '111111111111111@s.whatsapp.net',
              phoneNumber: '111111111111111@s.whatsapp.net',
              lid: '22222222222222@lid'
            },
            status: 'action_required',
            actionReason: 'privacy_restriction',
            inviteDeliveryStatus: 'failed_before_send',
            isInviteV4Sent: false,
            replayed: true
          }
        } satisfies RequiredGroupCreatorAddClaim)
      }),
      identityEvidenceService(evidence),
      managedSubgroup('technical_retry_pending')
    );

    expect(result).toMatchObject({
      status: 'blocked',
      preconditionReason: 'creator_membership_pending'
    });
    expect(result.created.participants[PHONE_WID]).toMatchObject({
      requiredCreatorMembershipStatus: 'technical_retry_pending',
      message: expect.stringContaining('identity validation failed')
    });
    expect(result.created.participants[PHONE_WID]).not.toMatchObject({
      requiredCreatorMembershipStatus: 'privacy_action_required'
    });
  });

  it.each([
    ['failed_before_send', 'privacy_action_required'],
    ['outcome_uncertain', 'privacy_invite_delivery_uncertain']
  ] as const)(
    'persists the exact privacy fallback state for invite delivery %s',
    async (inviteDeliveryStatus, expectedStatus) => {
      const evidence = creatorEvidence();
      const result = await reconcileRequiredCommunitySubgroupCreator(
        creatorTransport({
          getGroupParticipants: vi.fn().mockResolvedValue([]),
          claimRequiredGroupCreatorAdd: vi.fn().mockResolvedValue({
            status: 'completed',
            creatorIdentityId: IDENTITY_ID,
            providerWid: LID_WID,
            result: {
              creatorIdentityId: IDENTITY_ID,
              providerWid: LID_WID,
              providerObservation: {
                jid: LID_WID,
                phoneNumber: PHONE_WID,
                lid: LID_WID
              },
              status: 'action_required',
              statusCode: 403,
              actionReason: 'privacy_restriction',
              inviteDeliveryStatus,
              isInviteV4Sent: false,
              replayed: true
            }
          } satisfies RequiredGroupCreatorAddClaim)
        }),
        identityEvidenceService(evidence),
        managedSubgroup('technical_retry_pending')
      );

      expect(result).toMatchObject({
        status: 'blocked',
        preconditionReason: 'creator_action_required'
      });
      expect(result.created.participants[PHONE_WID]).toMatchObject({
        requiredCreatorMembershipStatus: expectedStatus,
        statusCode: 403
      });
    }
  );
});

type CreatorIdentityService = Pick<
  IdentityAddressService,
  'correlateGroupParticipantEvidence' | 'resolveGroupParticipantEvidenceByIdentityId'
>;

function creatorEvidence(): GroupParticipantIdentityEvidence {
  return buildGroupParticipantIdentityEvidence({
    identityId: IDENTITY_ID,
    canonicalWid: LEGACY_PHONE_WID,
    providerTargets: {
      baileys: PHONE_WID,
      whatsmeow: LID_WID
    },
    correlationWids: [PHONE_WID, LID_WID]
  });
}

function identityEvidenceService(evidence: GroupParticipantIdentityEvidence): CreatorIdentityService {
  return {
    resolveGroupParticipantEvidenceByIdentityId: vi.fn(async (identityId: string) => {
      if (identityId !== evidence.identityId) {
        throw new Error(`unknown identity ${identityId}`);
      }
      return evidence;
    }),
    correlateGroupParticipantEvidence: vi.fn((values, observation) => {
      const observed = normalizedTestProviderWid(observation);
      const matches = values.filter((candidate: GroupParticipantIdentityEvidence) => (
        candidate.correlationWids.includes(observed)
      ));
      if (matches.length === 1) {
        return matches[0]!;
      }
      throw new GroupParticipantIdentityCorrelationError(
        matches.length === 0 ? 'unknown_alias' : 'ambiguous_alias',
        `No unique identity evidence for ${observation.jid}`
      );
    })
  };
}

function normalizedTestProviderWid(observation: GroupParticipantIdentityObservation): string {
  return observation.jid
    .trim()
    .replace(/^([^:@]+):\d+@(lid|s\.whatsapp\.net)$/i, '$1@$2')
    .replace(/@c\.us$/i, '@s.whatsapp.net');
}

function managedSubgroup(
  status: NonNullable<
    ManagedCommunitySubgroup['participants'][string]['requiredCreatorMembershipStatus']
  >
): ManagedCommunitySubgroup {
  const evidence = creatorEvidence();
  return {
    chatId: CHAT_ID,
    title: 'Bloco em Sesimbra',
    requiredCreator: {
      identityId: IDENTITY_ID,
      participantWid: PHONE_WID,
      evidenceDigest: evidence.evidenceDigest
    },
    participants: {
      [PHONE_WID]: {
        message: 'persisted recovery state',
        isGroupCreator: false,
        isInviteV4Sent: false,
        requiredCreatorMembershipStatus: status
      }
    }
  };
}

function creatorTransport(overrides: Partial<TransportAdapter>): TransportAdapter {
  return {
    getGroupParticipants: vi.fn().mockResolvedValue([]),
    claimRequiredGroupCreatorAdd: vi.fn(),
    clearCommunityPendingInviteV4Participants: vi.fn(),
    addRequiredGroupCreatorOnce: vi.fn(),
    linkCommunityGroup: vi.fn(),
    ...overrides
  } as unknown as TransportAdapter;
}
