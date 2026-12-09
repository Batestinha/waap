import { describe, expect, it, vi } from 'vitest';
import { transportCapabilitySet } from '../../src/platform/transport/capabilities';
import { acceptedPairingCode } from '../../src/platform/transport/pairingCode';
import { buildGroupParticipantIdentityEvidence } from '../../src/platform/identity/groupParticipantIdentityEvidence';
import {
  createTransportRouter as createPlatformTransportRouter,
  TRANSPORT_PROVIDER_STATUS_TIMEOUT_MS,
  TransportCapabilityError,
  type TransportProviderBinding,
  type TransportRouterOptions
} from '../../src/platform/transport/router';
import {
  TransportDeliveryError,
  TransportProviderUnavailableError,
  TransportRateLimitError
} from '../../src/platform/transport/transportErrors';
import { OUTBOUND_DOCUMENT_MAX_BYTES } from '../../src/platform/transport/transportFileLoader';
import {
  MockTransportAdapter,
  type ChatMessageFetchOptions,
  type NormalizedMessage,
  type PollVoteReadback,
  type PollVoteUpdate,
  type SendTextOptions,
  type TransportProviderRuntimeId,
  type TransportProviderState,
  type TransportStatusSnapshot
} from '../support/transportTypes';
import { createTestGroupControlGovernorRuntime } from '../support/groupControlGovernor';

const testIdentityAddresses = {
  resolveDeliveryAddress: async (wid: string) => wid,
  resolveGroupParticipantAddress: async (wid: string) => wid,
  resolveMentionAddress: async (wid: string) => wid
};

function participantEvidence(input: {
  identityId: string;
  phoneWid: string;
  lidWid?: string | undefined;
}) {
  return buildGroupParticipantIdentityEvidence({
    identityId: input.identityId,
    canonicalWid: input.phoneWid.replace('@s.whatsapp.net', '@c.us'),
    providerTargets: {
      baileys: input.phoneWid,
      whatsmeow: input.lidWid ?? input.phoneWid
    },
    correlationWids: [input.phoneWid, input.lidWid]
      .filter((wid): wid is string => wid !== undefined)
  });
}

function createTransportRouter(
  provider: TransportProviderBinding,
  options: Omit<TransportRouterOptions, 'groupControlGovernor'> &
    Partial<Pick<TransportRouterOptions, 'groupControlGovernor'>> = {}
) {
  return createPlatformTransportRouter(provider, {
    identityAddresses: testIdentityAddresses,
    ...options,
    groupControlGovernor: options.groupControlGovernor ?? createTestGroupControlGovernorRuntime()
  });
}

describe('createTransportRouter', () => {
  it('pins interactive group reads and forwards their deadline to the governor', async () => {
    const whatsmeow = new MockTransportAdapter();
    const whatsmeowMetadata = vi.spyOn(whatsmeow, 'getGroupMetadataSnapshot').mockRejectedValue(
      new TransportProviderUnavailableError('whatsmeow', 'temporarily unavailable')
    );
    const governor = createTestGroupControlGovernorRuntime();
    const governorRun = vi.spyOn(governor, 'run');
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: whatsmeow,
      capabilities: transportCapabilitySet(['getGroupMetadataSnapshot'])
    }, {
      groupControlGovernor: governor
    });
    const controller = new AbortController();

    await expect(transport.getGroupMetadataSnapshot('group@g.us', {
      requiredProviderId: 'whatsmeow',
      governorPriority: 'interactive',
      signal: controller.signal
    })).rejects.toBeInstanceOf(TransportProviderUnavailableError);

    expect(whatsmeowMetadata).toHaveBeenCalledOnce();
    expect(governorRun).toHaveBeenCalledWith(
      'getGroupMetadataSnapshot',
      expect.any(Function),
      { priority: 'interactive', signal: controller.signal }
    );
  });

  it('surfaces whatsmeow failures to Poll Assistant operations that require it', async () => {
    const whatsmeow = new MockTransportAdapter();
    const whatsmeowText = vi.spyOn(whatsmeow, 'sendText').mockRejectedValue(
      new TransportProviderUnavailableError('whatsmeow', 'temporarily unavailable')
    );
    const whatsmeowContact = vi.spyOn(whatsmeow, 'isKnownContact').mockRejectedValue(
      new TransportProviderUnavailableError('whatsmeow', 'temporarily unavailable')
    );
    const whatsmeowPoll = vi.spyOn(whatsmeow, 'sendPoll').mockRejectedValue(
      new TransportDeliveryError('provider response was lost', 'unknown', 'delivery_unknown')
    );
    const whatsmeowSnapshot = vi.fn().mockRejectedValue(
      new TransportProviderUnavailableError('whatsmeow', 'temporarily unavailable')
    );
    const whatsmeowReleaseReceipt = vi.fn().mockRejectedValue(
      new TransportProviderUnavailableError('whatsmeow', 'temporarily unavailable')
    );
    const whatsmeowReleaseReceiptsByOwner = vi.fn().mockRejectedValue(
      new TransportProviderUnavailableError('whatsmeow', 'temporarily unavailable')
    );
    const whatsmeowReactivateHistoryOwner = vi.fn().mockRejectedValue(
      new TransportProviderUnavailableError('whatsmeow', 'temporarily unavailable')
    );
    Object.assign(whatsmeow, {
      getGroupParticipantSnapshot: whatsmeowSnapshot,
      releasePollSendReceipt: whatsmeowReleaseReceipt,
      releasePollSendReceiptsByOwner: whatsmeowReleaseReceiptsByOwner,
      reactivatePollSendHistoryOwner: whatsmeowReactivateHistoryOwner
    });
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: whatsmeow,
      capabilities: transportCapabilitySet([
        'sendText',
        'sendPoll',
        'isKnownContact',
        'getGroupParticipantSnapshot',
        'releasePollSendReceipt',
        'releasePollSendReceiptsByOwner',
        'reactivatePollSendHistoryOwner'
      ])
    });

    await expect(transport.sendText('group@g.us', 'result', {
      requiredProviderId: 'whatsmeow'
    })).rejects.toBeInstanceOf(TransportProviderUnavailableError);
    await expect(transport.sendPoll('group@g.us', 'Question?', ['A', 'B'], {
      requiredProviderId: 'whatsmeow'
    })).rejects.toMatchObject({ certainty: 'unknown' });
    await expect(transport.isKnownContact('recipient@lid', {
      requiredProviderId: 'whatsmeow'
    })).rejects.toBeInstanceOf(TransportProviderUnavailableError);
    await expect(transport.getGroupParticipantSnapshot?.('group@g.us', {
      requiredProviderId: 'whatsmeow'
    })).rejects.toBeInstanceOf(TransportProviderUnavailableError);
    await expect(transport.releasePollSendReceipt?.(
      'group@g.us',
      'poll-key',
      'official.poll-assistant',
      { requiredProviderId: 'whatsmeow' }
    )).rejects.toBeInstanceOf(TransportProviderUnavailableError);
    await expect(transport.releasePollSendReceiptsByOwner?.(
      'official.poll-assistant',
      { requiredProviderId: 'whatsmeow' }
    )).rejects.toBeInstanceOf(TransportProviderUnavailableError);
    await expect(transport.reactivatePollSendHistoryOwner?.(
      'official.poll-assistant',
      { requiredProviderId: 'whatsmeow' }
    )).rejects.toBeInstanceOf(TransportProviderUnavailableError);

    expect(whatsmeowText).toHaveBeenCalledOnce();
    expect(whatsmeowPoll).toHaveBeenCalledOnce();
    expect(whatsmeowContact).toHaveBeenCalledOnce();
    expect(whatsmeowSnapshot).toHaveBeenCalledOnce();
    expect(whatsmeowReleaseReceipt).toHaveBeenCalledOnce();
    expect(whatsmeowReleaseReceiptsByOwner).toHaveBeenCalledOnce();
    expect(whatsmeowReactivateHistoryOwner).toHaveBeenCalledOnce();
  });

  it('rejects oversized documents before identity addressing or provider invocation', async () => {
    const provider = new MockTransportAdapter();
    const resolveDeliveryAddress = vi.fn(async (wid: string) => wid);
    const resolveGroupParticipantAddress = vi.fn(async (wid: string) => wid);
    const resolveMentionAddress = vi.fn(async (wid: string) => wid);
    const transport = createPlatformTransportRouter({
      id: 'whatsmeow',
      adapter: provider,
      capabilities: transportCapabilitySet(['sendDocument'])
    }, {
      groupControlGovernor: createTestGroupControlGovernorRuntime(),
      identityAddresses: {
        resolveDeliveryAddress,
        resolveGroupParticipantAddress,
        resolveMentionAddress
      }
    });

    await expect(transport.sendDocument('member@lid', {
      filename: 'oversized.pdf',
      mimeType: 'application/pdf',
      buffer: { length: OUTBOUND_DOCUMENT_MAX_BYTES + 1 } as unknown as Buffer
    }, {
      privateDeliveryFallback: {
        chatId: 'group@g.us',
        mentionedWids: ['member@lid']
      }
    })).rejects.toMatchObject({
      certainty: 'not_sent',
      code: 'file_too_large'
    });

    expect(resolveDeliveryAddress).not.toHaveBeenCalled();
    expect(resolveGroupParticipantAddress).not.toHaveBeenCalled();
    expect(resolveMentionAddress).not.toHaveBeenCalled();
    expect(provider.sentMessages).toEqual([]);
  });

  it('fails closed before identity-sensitive calls when the authoritative service is absent', async () => {
    const provider = new MockTransportAdapter();
    const transport = createPlatformTransportRouter({
      id: 'whatsmeow',
      adapter: provider,
      capabilities: transportCapabilitySet(['sendText'])
    }, { groupControlGovernor: createTestGroupControlGovernorRuntime() });

    await expect(transport.sendText('user@c.us', 'private'))
      .rejects.toThrow('Transport method sendText requires IdentityAddressService.');
    expect(provider.sentMessages).toEqual([]);
  });

  it('maps private targets, pins, and mentions only through the authoritative service', async () => {
    const provider = new MockTransportAdapter();
    const resolveDeliveryAddress = vi.fn(async () => '10000000000027@lid');
    const resolveGroupParticipantAddress = vi.fn(async (wid: string) => wid);
    const resolveMentionAddress = vi.fn(async () => '351999000104@s.whatsapp.net');
    const transport = createPlatformTransportRouter({
      id: 'whatsmeow',
      adapter: provider,
      capabilities: transportCapabilitySet(['sendText'])
    }, {
      groupControlGovernor: createTestGroupControlGovernorRuntime(),
      identityAddresses: {
        resolveDeliveryAddress,
        resolveGroupParticipantAddress,
        resolveMentionAddress
      }
    });

    await transport.sendText('351999000104@c.us', 'private', {
      requiredRemoteChatId: '351999000104@c.us',
      mentionedWids: ['351999000104@c.us'],
      privateDeliveryFallback: {
        chatId: 'group@g.us',
        mentionedWids: ['351999000104@c.us']
      }
    });

    expect(provider.sentMessages).toEqual([{
      chatId: '10000000000027@lid',
      kind: 'text',
      payload: {
        text: 'private',
        options: {
          requiredRemoteChatId: '10000000000027@lid',
          mentionedWids: ['351999000104@s.whatsapp.net'],
          privateDeliveryFallback: {
            chatId: 'group@g.us',
            mentionedWids: ['351999000104@s.whatsapp.net']
          }
        }
      }
    }]);
    expect(resolveDeliveryAddress).toHaveBeenCalledTimes(2);
    expect(resolveGroupParticipantAddress).not.toHaveBeenCalled();
    expect(resolveMentionAddress).toHaveBeenCalledTimes(2);
  });

  it('routes every call to whatsmeow and tags readiness with its id', async () => {
    const primary = new RecordingTransport('primary@mock');
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: primary,
      capabilities: transportCapabilitySet(['start', 'stop', 'sendText', 'getCurrentBotWid', 'deleteChat'])
    });
    const onReady = vi.fn();

    await transport.start({ onReady });
    await transport.sendText('chat@g.us', 'hello');
    await transport.deleteChat('chat@g.us');
    await expect(transport.setGroupMemberTag('chat@g.us', 'speaker')).rejects.toBeInstanceOf(TransportCapabilityError);

    expect(onReady).toHaveBeenCalledWith('primary@mock', { providerId: 'whatsmeow' });
    expect(primary.calls).toEqual(['start', 'sendText:chat@g.us:hello', 'deleteChat:chat@g.us']);
  });

  it('does not let a never-settling history check occupy the stable group-control lane', async () => {
    let releaseHistoryProbe!: () => void;
    const historyProbeGate = new Promise<void>((resolve) => {
      releaseHistoryProbe = resolve;
    });
    const stable = new MockTransportAdapter('stable@mock');
    const historyProbe = vi.spyOn(stable, 'canSendGroupHistoryBundle').mockImplementation(async () => {
      await historyProbeGate;
      return true;
    });
    const stableParticipants = vi.spyOn(stable, 'getGroupParticipants').mockResolvedValue([]);
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: stable,
      capabilities: transportCapabilitySet(['start', 'stop', 'getGroupParticipants', 'canSendGroupHistoryBundle'])
    });

    await transport.start({});
    const pendingHistoryProbe = transport.canSendGroupHistoryBundle('chat@g.us');
    await vi.waitFor(() => expect(historyProbe).toHaveBeenCalledOnce());

    await expect(transport.getGroupParticipants('chat@g.us')).resolves.toEqual([]);
    expect(stableParticipants).toHaveBeenCalledOnce();

    releaseHistoryProbe();
    await expect(pendingHistoryProbe).resolves.toBe(true);
    await transport.stop();
  });

  it('keeps unsupported optional methods absent', () => {
    const primary = new RecordingTransport('primary@mock');
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: primary,
      capabilities: transportCapabilitySet(['start', 'stop', 'sendText'])
    });

    expect(transport.requestPairingCode).toBeUndefined();
  });

  it('tags QR and pairing-code events with the provider id', async () => {
    const primary = new EventfulTransport('primary@mock');
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: primary,
      capabilities: transportCapabilitySet(['start', 'stop'])
    });
    const onQrCode = vi.fn();
    const onPairingCode = vi.fn();

    await transport.start({ onQrCode, onPairingCode });

    expect(onQrCode).toHaveBeenCalledWith(expect.objectContaining({
      value: 'qr-from-provider',
      providerId: 'whatsmeow'
    }));
    expect(onPairingCode).toHaveBeenCalledWith('PAIR1234', 'whatsmeow');
  });

  it('throws a capability error for unsupported required methods', async () => {
    const primary = new RecordingTransport('primary@mock');
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: primary,
      capabilities: transportCapabilitySet(['start', 'stop', 'sendText'])
    });

    await expect(transport.setGroupMemberTag('chat@g.us', 'speaker')).rejects.toBeInstanceOf(TransportCapabilityError);
  });

  it('surfaces whatsmeow being unavailable', async () => {
    const primary = new RecordingTransport('primary@mock', { unavailableSendText: true });
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: primary,
      capabilities: transportCapabilitySet(['start', 'stop', 'sendText'])
    });

    await expect(transport.sendText('chat@g.us', 'hello')).rejects.toBeInstanceOf(TransportProviderUnavailableError);

    expect(primary.calls).toEqual(['sendText:chat@g.us:hello']);
  });

  it('keeps createGroup on whatsmeow when it is unavailable before dispatch', async () => {
    const unavailable = new TransportProviderUnavailableError(
      'whatsmeow',
      'Whatsmeow was unavailable before createGroup dispatch.'
    );
    const primary = new RecordingTransport('primary@mock', { createGroupError: unavailable });
    const resolveGroupParticipantAddress = vi.fn(async (
      wid: string,
      _providerId: TransportProviderRuntimeId
    ) => wid);
    const transport = createPlatformTransportRouter({
      id: 'whatsmeow',
      adapter: primary,
      capabilities: transportCapabilitySet(['start', 'stop', 'createGroup'])
    }, {
      groupControlGovernor: createTestGroupControlGovernorRuntime(),
      identityAddresses: {
        resolveDeliveryAddress: async (wid) => wid,
        resolveGroupParticipantAddress,
        resolveMentionAddress: async (wid) => wid
      }
    });

    await expect(transport.createGroup('Event Crew', ['voter@lid'], {
      autoSendInviteV4: true
    })).rejects.toBe(unavailable);

    expect(primary.calls).toEqual(['createGroup:Event Crew:voter@lid']);
    expect(resolveGroupParticipantAddress.mock.calls).toEqual([['voter@lid', 'whatsmeow']]);
  });

  it('does not replay an outcome-unknown createGroup failure', async () => {
    const ambiguous = new Error('WhatsApp createGroup failed after its response was lost.');
    const primary = new RecordingTransport('primary@mock', {
      createGroupError: ambiguous
    });
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: primary,
      capabilities: transportCapabilitySet(['start', 'stop', 'createGroup'])
    });

    await expect(transport.createGroup('Event Crew', [])).rejects.toBe(ambiguous);
    expect(primary.calls).toEqual(['createGroup:Event Crew:']);
    await transport.stop();
  });

  it('routes creator-only community subgroup candidate creation exclusively to whatsmeow without re-projecting IAS evidence', async () => {
    const whatsmeowOwner = new RecordingTransport('whatsmeow@mock');
    const resolveGroupParticipantAddress = vi.fn(async (wid: string, providerId: TransportProviderRuntimeId) =>
      providerId === 'whatsmeow' && wid === 'member@lid' ? 'member@s.whatsapp.net' : wid
    );
    const resolveDeliveryAddress = vi.fn(async (wid: string) => wid);
    const creatorEvidence = participantEvidence({
      identityId: 'member-id',
      phoneWid: '351999000111@s.whatsapp.net',
      lidWid: '100000000000001@lid'
    });
    const transport = createPlatformTransportRouter({
      id: 'whatsmeow',
      adapter: whatsmeowOwner,
      capabilities: transportCapabilitySet(['start', 'stop', 'createCommunitySubgroupCandidate'])
    }, {
      groupControlGovernor: createTestGroupControlGovernorRuntime(),
      identityAddresses: {
        resolveDeliveryAddress,
        resolveGroupParticipantAddress,
        resolveMentionAddress: async (wid) => wid
      }
    });

    await expect(transport.createCommunitySubgroupCandidate(
      'Event Crew',
      'community@g.us',
      creatorEvidence
    )).resolves.toMatchObject({
      intendedParentCommunityJid: 'community@g.us',
      participants: {
        '351999000111@s.whatsapp.net': expect.objectContaining({ isInviteV4Sent: false })
      }
    });

    expect(resolveGroupParticipantAddress).not.toHaveBeenCalled();
    expect(resolveDeliveryAddress).not.toHaveBeenCalled();
    expect(whatsmeowOwner.lastCommunityCandidateCreatorEvidence).toBe(creatorEvidence);
    // whatsmeow is the primary (full events), so the router never starts it lazily: the only call is the creation.
    expect(whatsmeowOwner.calls).toEqual([
      'createCommunitySubgroupCandidate:Event Crew:community@g.us:351999000111@s.whatsapp.net'
    ]);
  });

  it('routes group membership IQ targets through the authoritative participant projection', async () => {
    const provider = new MockTransportAdapter();
    const resolveGroupParticipantAddress = vi.fn(async (
      wid: string,
      providerId: TransportProviderRuntimeId
    ) => `${wid.split('@')[0]}@${providerId === 'web' ? 'c.us' : 's.whatsapp.net'}`);
    const transport = createPlatformTransportRouter({
      id: 'whatsmeow',
      adapter: provider,
      capabilities: transportCapabilitySet([
        'addParticipant',
        'addParticipantsWithHistory',
        'removeParticipant',
        'promoteParticipant',
        'demoteParticipant',
        'approveMembershipRequest',
        'rejectMembershipRequest'
      ])
    }, {
      groupControlGovernor: createTestGroupControlGovernorRuntime(),
      identityAddresses: {
        resolveDeliveryAddress: async (wid) => wid,
        resolveGroupParticipantAddress,
        resolveMentionAddress: async (wid) => wid
      }
    });

    await transport.addParticipant('group@g.us', 'member-1@lid');
    await transport.addParticipantsWithHistory(
      'group@g.us',
      ['member-2@lid', 'member-3@lid'],
      { selectedMessageCount: 25 }
    );
    await transport.removeParticipant('group@g.us', 'member-4@lid');
    await transport.promoteParticipant('group@g.us', 'member-5@lid');
    await transport.demoteParticipant('group@g.us', 'member-6@lid');
    await transport.approveMembershipRequest('group@g.us', 'member-7@lid');
    await transport.rejectMembershipRequest('group@g.us', 'member-8@lid');

    expect(provider.sentMessages).toEqual([
      expect.objectContaining({ kind: 'addParticipant', payload: { participantWid: 'member-1@s.whatsapp.net' } }),
      expect.objectContaining({
        kind: 'addParticipantsWithHistory',
        payload: {
          participantWids: ['member-2@s.whatsapp.net', 'member-3@s.whatsapp.net'],
          options: { selectedMessageCount: 25 }
        }
      }),
      expect.objectContaining({ kind: 'removeParticipant', payload: { participantWid: 'member-4@s.whatsapp.net' } }),
      expect.objectContaining({ kind: 'promoteParticipant', payload: { participantWid: 'member-5@s.whatsapp.net' } }),
      expect.objectContaining({ kind: 'demoteParticipant', payload: { participantWid: 'member-6@s.whatsapp.net' } }),
      expect.objectContaining({ kind: 'approveMembershipRequest', payload: { participantWid: 'member-7@s.whatsapp.net' } }),
      expect.objectContaining({ kind: 'rejectMembershipRequest', payload: { participantWid: 'member-8@s.whatsapp.net' } })
    ]);
    expect(resolveGroupParticipantAddress).toHaveBeenCalledTimes(8);
    expect(resolveGroupParticipantAddress.mock.calls.every(([, providerId]) => providerId === 'whatsmeow')).toBe(true);
  });

  it('preserves immutable IAS evidence for the required-creator claim and its frozen execute target', async () => {
    const provider = new MockTransportAdapter();
    const creatorEvidence = participantEvidence({
      identityId: 'identity-123',
      phoneWid: '351911111111@s.whatsapp.net',
      lidWid: '100000000000001@lid'
    });
    const claim = vi.spyOn(provider, 'claimRequiredGroupCreatorAdd').mockResolvedValue({
      status: 'claimed_pre_execute',
      creatorIdentityId: 'identity-123',
      providerWid: '100000000000001@lid',
      claimToken: 'provider-token'
    });
    const addOnce = vi.spyOn(provider, 'addRequiredGroupCreatorOnce').mockResolvedValue({
      creatorIdentityId: 'identity-123',
      providerWid: '100000000000001@lid',
      status: 'added',
      statusCode: 200,
      isInviteV4Sent: false,
      replayed: false
    });
    const resolveGroupParticipantAddress = vi.fn(async (wid: string) => wid);
    const transport = createPlatformTransportRouter({
      id: 'whatsmeow',
      adapter: provider,
      capabilities: transportCapabilitySet([
        'claimRequiredGroupCreatorAdd',
        'addRequiredGroupCreatorOnce'
      ])
    }, {
      groupControlGovernor: createTestGroupControlGovernorRuntime(),
      identityAddresses: {
        resolveDeliveryAddress: async (wid) => wid,
        resolveGroupParticipantAddress,
        resolveMentionAddress: async (wid) => wid
      }
    });
    const idempotencyKey = 'receipt:key/with exact bytes';
    const claimToken = 'one-use token/with exact bytes';

    await expect(transport.claimRequiredGroupCreatorAdd(
      'child@g.us',
      creatorEvidence,
      idempotencyKey,
      'create_or_rearm'
    )).resolves.toEqual({
      status: 'claimed_pre_execute',
      creatorIdentityId: 'identity-123',
      providerWid: '100000000000001@lid',
      claimToken: 'provider-token'
    });
    await expect(transport.addRequiredGroupCreatorOnce(
      'child@g.us',
      'identity-123',
      '100000000000001@lid',
      idempotencyKey,
      claimToken
    )).resolves.toMatchObject({ status: 'added' });

    expect(claim).toHaveBeenCalledWith(
      'child@g.us',
      creatorEvidence,
      idempotencyKey,
      'create_or_rearm'
    );
    expect(addOnce).toHaveBeenCalledWith(
      'child@g.us',
      'identity-123',
      '100000000000001@lid',
      idempotencyKey,
      claimToken
    );
    expect(resolveGroupParticipantAddress).not.toHaveBeenCalled();
  });

  it('preserves IAS participant evidence and exact invite-v4 targets across community operations', async () => {
    const provider = new MockTransportAdapter();
    const probe = vi.spyOn(provider, 'probeCommunitySubgroupLink');
    const rearm = vi.spyOn(provider, 'rearmNeverAttemptedCommunitySubgroupLink');
    const clearPending = vi.spyOn(provider, 'clearCommunityPendingInviteV4Participants');
    const link = vi.spyOn(provider, 'linkCommunityGroup');
    const resolveGroupParticipantAddress = vi.fn(async (
      wid: string,
      providerId: TransportProviderRuntimeId
    ) => providerId === 'whatsmeow' ? `${wid.split('@')[0]}@s.whatsapp.net` : wid);
    const transport = createPlatformTransportRouter({
      id: 'whatsmeow',
      adapter: provider,
      capabilities: transportCapabilitySet([
        'probeCommunitySubgroupLink',
        'rearmNeverAttemptedCommunitySubgroupLink',
        'clearCommunityPendingInviteV4Participants',
        'linkCommunityGroup'
      ])
    }, {
      groupControlGovernor: createTestGroupControlGovernorRuntime(),
      identityAddresses: {
        resolveDeliveryAddress: async (wid) => wid,
        resolveGroupParticipantAddress,
        resolveMentionAddress: async (wid) => wid
      }
    });
    const expectedEvidence = participantEvidence({
      identityId: 'expected-id',
      phoneWid: '351999000111@s.whatsapp.net',
      lidWid: '100000000000001@lid'
    });
    const creatorEvidence = participantEvidence({
      identityId: 'creator-id',
      phoneWid: '351900000001@s.whatsapp.net',
      lidWid: '10000000000029@lid'
    });
    const pendingEvidence = {
      participantEvidence: creatorEvidence,
      providerWid: '10000000000029@lid'
    } as const;

    await transport.probeCommunitySubgroupLink(
      'child@g.us',
      'community@g.us',
      [expectedEvidence]
    );
    await transport.rearmNeverAttemptedCommunitySubgroupLink(
      'child@g.us',
      'community@g.us'
    );
    await transport.clearCommunityPendingInviteV4Participants(
      'child@g.us',
      [creatorEvidence]
    );
    await transport.linkCommunityGroup(
      'child@g.us',
      'community@g.us',
      [expectedEvidence],
      [pendingEvidence]
    );

    expect(probe).toHaveBeenCalledWith(
      'child@g.us',
      'community@g.us',
      [expectedEvidence]
    );
    expect(rearm).toHaveBeenCalledWith('child@g.us', 'community@g.us');
    expect(clearPending).toHaveBeenCalledWith(
      'child@g.us',
      [creatorEvidence]
    );
    expect(link).toHaveBeenCalledWith(
      'child@g.us',
      'community@g.us',
      [expectedEvidence],
      [pendingEvidence]
    );
    expect(resolveGroupParticipantAddress).not.toHaveBeenCalled();
  });

  it('delegates a community link exactly once to its whatsmeow owner without router readback', async () => {
    vi.useFakeTimers();
    // One whatsmeow adapter owns the link and serves the stable reads, so any router readback shows in its calls.
    const whatsmeowOwner: StableCommunityReadTransport = new StableCommunityReadTransport('whatsmeow@mock', {
      noopLinkCommunityGroupAttempts: 1,
      onCommunityLinkApplied: (childGroupJid, parentCommunityJid) =>
        whatsmeowOwner.observeLink(childGroupJid, parentCommunityJid)
    });
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: whatsmeowOwner,
      capabilities: transportCapabilitySet([
        'start',
        'stop',
        'getGroupMetadataSnapshot',
        'getCommunityLinkedGroups',
        'linkCommunityGroup',
        'unlinkCommunityGroup'
      ])
    });

    try {
      await transport.start({});
      await expect(
        transport.linkCommunityGroup('child@g.us', 'community@g.us')
      ).resolves.toBeUndefined();
    } finally {
      await transport.stop();
      vi.useRealTimers();
    }

    expect(whatsmeowOwner.calls).toEqual([
      'start',
      'linkCommunityGroup:child@g.us:community@g.us',
      'stop'
    ]);
  });

  it('delegates a community unlink exactly once to its whatsmeow owner without router readback', async () => {
    vi.useFakeTimers();
    // One whatsmeow adapter owns the unlink and serves the stable reads, so any router readback shows in its calls.
    const whatsmeowOwner: StableCommunityReadTransport = new StableCommunityReadTransport('whatsmeow@mock', {
      noopUnlinkCommunityGroupAttempts: 1,
      onCommunityUnlinkApplied: (childGroupJid, parentCommunityJid) =>
        whatsmeowOwner.observeUnlink(childGroupJid, parentCommunityJid)
    });
    whatsmeowOwner.observeLink('child@g.us', 'community@g.us');
    await whatsmeowOwner.linkCommunityGroup('child@g.us', 'community@g.us');
    whatsmeowOwner.calls.length = 0;
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: whatsmeowOwner,
      capabilities: transportCapabilitySet([
        'start',
        'stop',
        'getGroupMetadataSnapshot',
        'getCommunityLinkedGroups',
        'linkCommunityGroup',
        'unlinkCommunityGroup'
      ])
    });

    try {
      await transport.start({});
      await expect(
        transport.unlinkCommunityGroup('child@g.us', 'community@g.us')
      ).resolves.toBeUndefined();
    } finally {
      await transport.stop();
      vi.useRealTimers();
    }

    expect(whatsmeowOwner.calls).toEqual([
      'start',
      'unlinkCommunityGroup:child@g.us:community@g.us',
      'stop'
    ]);
  });

  it('returns the whatsmeow owner result without reconstructing link verification in the router', async () => {
    vi.useFakeTimers();
    // One whatsmeow adapter owns the link and serves the stable reads, so any router verification read shows in its calls.
    const whatsmeowOwner = new StableCommunityReadTransport('whatsmeow@mock', {
      noopLinkCommunityGroup: true
    });
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: whatsmeowOwner,
      capabilities: transportCapabilitySet([
        'start',
        'stop',
        'getGroupMetadataSnapshot',
        'getCommunityLinkedGroups',
        'linkCommunityGroup',
        'unlinkCommunityGroup'
      ])
    });

    try {
      await transport.start({});
      await expect(
        transport.linkCommunityGroup('child@g.us', 'community@g.us')
      ).resolves.toBeUndefined();
    } finally {
      await transport.stop();
      vi.useRealTimers();
    }

    expect(whatsmeowOwner.calls).toEqual([
      'start',
      'linkCommunityGroup:child@g.us:community@g.us',
      'stop'
    ]);
  });

  it('does not hot-reissue a whatsmeow community link after an explicit rate limit', async () => {
    vi.useFakeTimers();
    const rateLimit = Object.assign(new Error('rate-overlimit'), { data: 429 });
    // One whatsmeow adapter owns the link and serves the stable reads, so any router readback shows in its calls.
    const whatsmeowOwner = new StableCommunityReadTransport('whatsmeow@mock', {
      linkCommunityGroupError: rateLimit
    });
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: whatsmeowOwner,
      capabilities: transportCapabilitySet([
        'start',
        'stop',
        'getGroupMetadataSnapshot',
        'getCommunityLinkedGroups',
        'linkCommunityGroup'
      ])
    });

    try {
      await transport.start({});
      const linked = expect(
        transport.linkCommunityGroup('child@g.us', 'community@g.us')
      ).rejects.toMatchObject({
        code: 'rate_overlimit',
        providerId: 'whatsmeow',
        method: 'linkCommunityGroup',
        source: 'provider',
        outcome: 'unknown',
        cause: rateLimit
      });
      await vi.advanceTimersByTimeAsync(4_000);
      await linked;
    } finally {
      await transport.stop();
      vi.useRealTimers();
    }

    expect(whatsmeowOwner.calls).toEqual([
      'start',
      'linkCommunityGroup:child@g.us:community@g.us',
      'stop'
    ]);
  });

  it('serializes community mutations while ordinary sends remain available', async () => {
    let releaseLink!: () => void;
    const linkGate = new Promise<void>((resolve) => {
      releaseLink = resolve;
    });
    // whatsmeow owns the community mutations, serves the stable reads and sends the ordinary message.
    const whatsmeowOwner: StableCommunityReadTransport = new StableCommunityReadTransport('whatsmeow@mock', {
      linkCommunityGroupGate: linkGate,
      onCommunityLinkApplied: (childGroupJid, parentCommunityJid) =>
        whatsmeowOwner.observeLink(childGroupJid, parentCommunityJid),
      onCommunityUnlinkApplied: (childGroupJid, parentCommunityJid) =>
        whatsmeowOwner.observeUnlink(childGroupJid, parentCommunityJid)
    });
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: whatsmeowOwner,
      capabilities: transportCapabilitySet([
        'start',
        'stop',
        'sendText',
        'getGroupMetadataSnapshot',
        'getCommunityLinkedGroups',
        'linkCommunityGroup',
        'unlinkCommunityGroup'
      ])
    });

    await transport.start({});
    const linking = transport.linkCommunityGroup('child@g.us', 'community@g.us');
    await vi.waitFor(() => expect(whatsmeowOwner.calls).toContain(
      'linkCommunityGroup:child@g.us:community@g.us'
    ));
    const unlinking = transport.unlinkCommunityGroup('child@g.us', 'community@g.us');

    await expect(transport.sendText('other@g.us', 'unrelated')).resolves.toBeDefined();
    expect(whatsmeowOwner.calls).toContain('sendText:other@g.us:unrelated');
    expect(whatsmeowOwner.calls.filter((call) =>
      call.startsWith('linkCommunityGroup:') || call.startsWith('unlinkCommunityGroup:')
    )).toEqual([
      'linkCommunityGroup:child@g.us:community@g.us'
    ]);

    releaseLink();
    await expect(linking).resolves.toBeUndefined();
    await expect(unlinking).resolves.toBeUndefined();
    await transport.stop();

    expect(whatsmeowOwner.calls.filter((call) =>
      call.startsWith('linkCommunityGroup:') || call.startsWith('unlinkCommunityGroup:')
    )).toEqual([
      'linkCommunityGroup:child@g.us:community@g.us',
      'unlinkCommunityGroup:child@g.us:community@g.us'
    ]);
  });

  it('keeps the account quiet after an add falls back to a privacy invite', async () => {
    vi.useFakeTimers();
    const provider = new MockTransportAdapter();
    const addParticipant = vi.spyOn(provider, 'addParticipant')
      .mockResolvedValueOnce({
        participantWid: 'privacy@s.whatsapp.net',
        status: 'invited',
        statusCode: 403,
        isInviteV4Sent: true
      })
      .mockResolvedValueOnce({
        participantWid: 'next@s.whatsapp.net',
        status: 'added',
        statusCode: 200,
        isInviteV4Sent: false
      });
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: provider,
      capabilities: transportCapabilitySet(['start', 'stop', 'addParticipant'])
    }, {
      groupControlGovernor: createTestGroupControlGovernorRuntime({
        mutationSpacingMs: 2_000,
        spacingJitterMs: 0
      })
    });

    try {
      await expect(
        transport.addParticipant('group@g.us', 'privacy@s.whatsapp.net')
      ).resolves.toMatchObject({ status: 'invited', isInviteV4Sent: true });

      const nextAdd = transport.addParticipant('group@g.us', 'next@s.whatsapp.net');
      await vi.advanceTimersByTimeAsync(1_999);
      expect(addParticipant).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1);
      await expect(nextAdd).resolves.toMatchObject({ status: 'added' });
    } finally {
      await transport.stop();
      vi.useRealTimers();
    }

    expect(addParticipant).toHaveBeenCalledTimes(2);
  });

  it('stops providers concurrently with governor drain so shutdown can release an in-flight mutation', async () => {
    const stoppedError = new Error('provider stopped the in-flight mutation');
    let rejectMutation!: (error: Error) => void;
    const provider = new MockTransportAdapter();
    const addParticipant = vi.spyOn(provider, 'addParticipant').mockImplementation(() => (
      new Promise<never>((_resolve, reject) => {
        rejectMutation = reject;
      })
    ));
    const stopProvider = vi.spyOn(provider, 'stop').mockImplementation(async () => {
      rejectMutation(stoppedError);
    });
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: provider,
      capabilities: transportCapabilitySet(['start', 'stop', 'addParticipant'])
    });

    await transport.start({});
    const mutation = transport.addParticipant('group@g.us', 'member@s.whatsapp.net');
    await vi.waitFor(() => expect(addParticipant).toHaveBeenCalledOnce());
    const mutationFailure = expect(mutation).rejects.toBe(stoppedError);

    await expect(transport.stop()).resolves.toBeUndefined();
    await mutationFailure;
    expect(stopProvider).toHaveBeenCalledOnce();
  });

  it('still drains the governor and providers when native pacer closure fails', async () => {
    const closeError = new Error('native pacer close failed');
    const provider = new MockTransportAdapter();
    const stopProvider = vi.spyOn(provider, 'stop');
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: provider,
      capabilities: transportCapabilitySet(['start', 'stop'])
    }, {
      closeNativeGroupMutationPacer: () => {
        throw closeError;
      }
    });

    await transport.start({});
    await expect(transport.stop()).rejects.toBe(closeError);
    expect(stopProvider).toHaveBeenCalledOnce();
  });

  it('opens an account cooldown after a typed provider rate limit without replaying queued mutations', async () => {
    vi.useFakeTimers();
    const rateLimit = new TransportRateLimitError({
      providerId: 'whatsmeow',
      method: 'linkCommunityGroup',
      source: 'provider',
      outcome: 'unknown'
    });
    const whatsmeowOwner: StableCommunityReadTransport = new StableCommunityReadTransport('whatsmeow@mock', {
      linkCommunityGroupError: rateLimit,
      linkCommunityGroupErrorAttempts: 1,
      onCommunityLinkApplied: (childGroupJid, parentCommunityJid) =>
        whatsmeowOwner.observeLink(childGroupJid, parentCommunityJid)
    });
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: whatsmeowOwner,
      capabilities: transportCapabilitySet([
        'start',
        'stop',
        'getGroupMetadataSnapshot',
        'getCommunityLinkedGroups',
        'linkCommunityGroup'
      ])
    });

    try {
      await transport.start({});
      await expect(
        transport.linkCommunityGroup('child@g.us', 'community@g.us')
      ).rejects.toBe(rateLimit);
      await expect(
        transport.linkCommunityGroup('child@g.us', 'community@g.us')
      ).rejects.toMatchObject({
        code: 'rate_overlimit',
        source: 'local_cooldown',
        outcome: 'not_attempted'
      });
    } finally {
      await transport.stop();
      vi.useRealTimers();
    }

    expect(whatsmeowOwner.calls.filter((call) => call.startsWith('linkCommunityGroup:'))).toHaveLength(1);
  });

  it('normalizes a raw structured provider 429 and defers a different governed mutation', async () => {
    const rawRateLimit = { response: { status: 429 } };
    const provider = new MockTransportAdapter();
    const setTag = vi.spyOn(provider, 'setGroupMemberTag').mockRejectedValueOnce(rawRateLimit);
    const setPicture = vi.spyOn(provider, 'setGroupPicture');
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: provider,
      capabilities: transportCapabilitySet(['start', 'stop', 'setGroupMemberTag', 'setGroupPicture'])
    });

    await expect(transport.setGroupMemberTag('first@g.us', 'speaker')).rejects.toMatchObject({
      code: 'rate_overlimit',
      providerId: 'whatsmeow',
      method: 'setGroupMemberTag',
      source: 'provider',
      outcome: 'unknown',
      cause: rawRateLimit
    });
    await expect(transport.setGroupPicture('second@g.us', {
      filename: 'picture.jpg',
      mimeType: 'image/jpeg',
      buffer: Buffer.from('picture')
    })).rejects.toMatchObject({
      code: 'rate_overlimit',
      source: 'local_cooldown',
      outcome: 'not_attempted'
    });

    expect(setTag).toHaveBeenCalledOnce();
    expect(setPicture).not.toHaveBeenCalled();
    await transport.stop();
  });

  it('does not reinterpret an error returned by the whatsmeow community-link owner', async () => {
    // One whatsmeow adapter owns the link and serves the stable reads, so any router readback shows in its calls.
    const whatsmeowOwner: StableCommunityReadTransport = new StableCommunityReadTransport('whatsmeow@mock', {
      linkCommunityGroupError: new Error('request aborted after mutation'),
      applyLinkBeforeError: true,
      onCommunityLinkApplied: (childGroupJid, parentCommunityJid) =>
        whatsmeowOwner.observeLink(childGroupJid, parentCommunityJid)
    });
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: whatsmeowOwner,
      capabilities: transportCapabilitySet([
        'start',
        'stop',
        'getGroupMetadataSnapshot',
        'getCommunityLinkedGroups',
        'linkCommunityGroup'
      ])
    });

    await transport.start({});
    await expect(transport.linkCommunityGroup('child@g.us', 'community@g.us')).rejects.toThrow(
      'request aborted after mutation'
    );
    await transport.stop();

    expect(whatsmeowOwner.calls).toEqual(['start', 'linkCommunityGroup:child@g.us:community@g.us', 'stop']);
  });

  it('does not reinterpret an error returned by the whatsmeow community-unlink owner', async () => {
    // One whatsmeow adapter owns the unlink and serves the stable reads, so any router readback shows in its calls.
    const whatsmeowOwner: StableCommunityReadTransport = new StableCommunityReadTransport('whatsmeow@mock', {
      unlinkCommunityGroupError: new Error('request aborted after mutation'),
      applyUnlinkBeforeError: true,
      onCommunityUnlinkApplied: (childGroupJid, parentCommunityJid) =>
        whatsmeowOwner.observeUnlink(childGroupJid, parentCommunityJid)
    });
    whatsmeowOwner.observeLink('child@g.us', 'community@g.us');
    await whatsmeowOwner.linkCommunityGroup('child@g.us', 'community@g.us');
    whatsmeowOwner.calls.length = 0;
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: whatsmeowOwner,
      capabilities: transportCapabilitySet([
        'start',
        'stop',
        'getGroupMetadataSnapshot',
        'getCommunityLinkedGroups',
        'linkCommunityGroup',
        'unlinkCommunityGroup'
      ])
    });

    await transport.start({});
    await expect(transport.unlinkCommunityGroup('child@g.us', 'community@g.us')).rejects.toThrow(
      'request aborted after mutation'
    );
    await transport.stop();

    expect(whatsmeowOwner.calls).toEqual(['start', 'unlinkCommunityGroup:child@g.us:community@g.us', 'stop']);
  });

  it('routes pinning to whatsmeow', async () => {
    const whatsmeow = new RecordingTransport('whatsmeow@mock');
    const messageId = 'false_group@g.us_message-1_user@lid';
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: whatsmeow,
      capabilities: transportCapabilitySet(['start', 'stop', 'pinMessage', 'unpinMessage'])
    });

    await transport.start({});
    await expect(transport.pinMessage(messageId, 86400)).resolves.toBeUndefined();
    await expect(transport.unpinMessage(messageId)).resolves.toBeUndefined();

    expect(whatsmeow.calls).toEqual([
      'start',
      `pinMessage:${messageId}:86400`,
      `unpinMessage:${messageId}`
    ]);
  });

  it('surfaces a whatsmeow pin rejection', async () => {
    const rejection = new Error('WhatsApp rejected pin: bot is not admin');
    const whatsmeow = new RecordingTransport('whatsmeow@mock', { pinMessageError: rejection });
    const messageId = 'false_group@g.us_message-1_user@lid';
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: whatsmeow,
      capabilities: transportCapabilitySet(['start', 'stop', 'pinMessage'])
    });

    await transport.start({});
    await expect(transport.pinMessage(messageId, 86400)).rejects.toThrow('not admin');
    expect(whatsmeow.calls).toEqual(['start', `pinMessage:${messageId}:86400`]);
  });


  it('surfaces real provider operation errors as they are', async () => {
    const primary = new RecordingTransport('primary@mock', { sendTextError: new Error('send failed') });
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: primary,
      capabilities: transportCapabilitySet(['start', 'stop', 'sendText'])
    });

    await expect(transport.sendText('chat@g.us', 'hello')).rejects.toThrow('send failed');
  });

  it('reports no active provider and no fallback while whatsmeow is not ready', async () => {
    const primary = new RecordingTransport('primary@mock', {
      statusProviderId: 'whatsmeow',
      transportReady: false,
      transportConnected: true,
      transportState: 'starting',
      transportMessage: 'not paired'
    });
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: primary,
      capabilities: transportCapabilitySet(['start', 'stop', 'sendText'])
    });

    const status = await transport.getTransportStatus?.();

    expect(status?.activeProviderId).toBeUndefined();
    expect(status?.fallbackReason).toBeUndefined();
    expect(status).toMatchObject({
      mode: 'hybrid',
      fallbackActive: false,
      components: [
        { providerId: 'whatsmeow', role: 'primary', ready: false, connected: true }
      ]
    });
    expect(status).not.toHaveProperty('groupControlGovernor');
  });

  it('bounds a provider status read that never settles', async () => {
    vi.useFakeTimers();
    const primary = new RecordingTransport('primary@mock');
    vi.spyOn(primary, 'getTransportStatus').mockImplementation(async () => new Promise<never>(() => undefined));
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: primary,
      capabilities: transportCapabilitySet(['start', 'stop'])
    });

    try {
      const statusPromise = transport.getTransportStatus?.();
      let settled = false;
      void statusPromise?.then(() => {
        settled = true;
      });

      await vi.advanceTimersByTimeAsync(TRANSPORT_PROVIDER_STATUS_TIMEOUT_MS - 1);
      expect(settled).toBe(false);
      await vi.advanceTimersByTimeAsync(1);

      await expect(statusPromise).resolves.toMatchObject({
        components: [{
          providerId: 'whatsmeow',
          ready: false,
          connected: false,
          state: 'unavailable',
          message: `whatsmeow transport status timed out after ${TRANSPORT_PROVIDER_STATUS_TIMEOUT_MS}ms.`
        }]
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('reports whatsmeow as the one component, active once ready', async () => {
    const primary = new RecordingTransport('primary@mock', {
      statusProviderId: 'whatsmeow',
      transportReady: true,
      transportConnected: true,
      transportState: 'ready'
    });
    const transport = createTransportRouter({
      id: 'whatsmeow',
      adapter: primary,
      capabilities: transportCapabilitySet(['start', 'stop', 'sendText'])
    });
    const onReady = vi.fn();

    await transport.start({ onReady });
    const status = await transport.getTransportStatus?.();

    expect(onReady).toHaveBeenCalledWith('primary@mock', { providerId: 'whatsmeow' });
    expect(status).toMatchObject({
      mode: 'hybrid',
      activeProviderId: 'whatsmeow',
      fallbackActive: false,
      components: [
        { providerId: 'whatsmeow', role: 'primary', ready: true, connected: true, features: ['sendText'], effectiveFeatures: ['sendText'] }
      ]
    });
  });
});

interface RecordingTransportOptions {
  unavailableSendText?: boolean | undefined;
  unavailableSetGroupMemberTag?: boolean | undefined;
  sendTextError?: Error | undefined;
  pinMessageError?: Error | undefined;
  createGroupError?: Error | undefined;
  noopLinkCommunityGroup?: boolean | undefined;
  noopLinkCommunityGroupAttempts?: number | undefined;
  noopUnlinkCommunityGroupAttempts?: number | undefined;
  linkCommunityGroupError?: Error | undefined;
  linkCommunityGroupErrorAttempts?: number | undefined;
  linkCommunityGroupGate?: Promise<void> | undefined;
  applyLinkBeforeError?: boolean | undefined;
  onCommunityLinkApplied?: ((childGroupJid: string, parentCommunityJid: string) => void | Promise<void>) | undefined;
  unlinkCommunityGroupError?: Error | undefined;
  applyUnlinkBeforeError?: boolean | undefined;
  onCommunityUnlinkApplied?: ((childGroupJid: string, parentCommunityJid: string) => void | Promise<void>) | undefined;
  pollVotes?: PollVoteUpdate[] | undefined;
  pollCoverage?: PollVoteReadback['coverage'] | undefined;
  statusProviderId?: TransportProviderRuntimeId | undefined;
  transportReady?: boolean | undefined;
  transportConnected?: boolean | undefined;
  transportState?: TransportProviderState | undefined;
  transportMessage?: string | undefined;
  startError?: Error | undefined;
  startGate?: Promise<void> | undefined;
  stopGate?: Promise<void> | undefined;
}

class RecordingTransport extends MockTransportAdapter {
  readonly calls: string[] = [];
  lastCommunityCandidateCreatorEvidence:
    | Parameters<MockTransportAdapter['createCommunitySubgroupCandidate']>[2]
    | undefined;
  private linkCommunityGroupAttempts = 0;
  private unlinkCommunityGroupAttempts = 0;

  constructor(
    private readonly recordingBotWid: string,
    private readonly options: RecordingTransportOptions = {}
  ) {
    super(recordingBotWid);
  }

  override async start(...args: Parameters<MockTransportAdapter['start']>): ReturnType<MockTransportAdapter['start']> {
    this.calls.push('start');
    if (this.options.startError) {
      throw this.options.startError;
    }
    await super.start(...args);
    await this.options.startGate;
  }

  override async stop(): ReturnType<MockTransportAdapter['stop']> {
    this.calls.push('stop');
    await super.stop();
    await this.options.stopGate;
  }

  override async sendText(chatId: string, text: string, options?: SendTextOptions) {
    this.calls.push(`sendText:${chatId}:${text}`);
    if (this.options.unavailableSendText) {
      throw new TransportProviderUnavailableError('whatsmeow', 'not paired');
    }
    if (this.options.sendTextError) {
      throw this.options.sendTextError;
    }
    return super.sendText(chatId, text, options);
  }

  override async getPollVotes(pollWaMsgId: string): Promise<PollVoteReadback> {
    this.calls.push(`getPollVotes:${pollWaMsgId}`);
    if (this.options.pollVotes || this.options.pollCoverage) {
      return {
        pollWaMsgId,
        coverage: this.options.pollCoverage ?? 'complete',
        source: this.recordingBotWid,
        votes: this.options.pollVotes ?? [],
        ...(this.options.pollCoverage === 'incomplete' ? { reason: 'test_incomplete' } : {})
      };
    }
    return super.getPollVotes(pollWaMsgId);
  }

  override async getChatMessages(chatId: string, options: ChatMessageFetchOptions = {}): Promise<NormalizedMessage[]> {
    this.calls.push(`getChatMessages:${chatId}:${options.limit ?? ''}`);
    return super.getChatMessages(chatId, options);
  }

  override async deleteChat(chatId: string): Promise<boolean> {
    this.calls.push(`deleteChat:${chatId}`);
    return super.deleteChat(chatId);
  }

  override async createGroup(...args: Parameters<MockTransportAdapter['createGroup']>): ReturnType<MockTransportAdapter['createGroup']> {
    const [title, participantWids] = args;
    this.calls.push(`createGroup:${title}:${participantWids.join(',')}`);
    if (this.options.createGroupError) {
      throw this.options.createGroupError;
    }
    return super.createGroup(...args);
  }

  override async createCommunitySubgroupCandidate(
    ...args: Parameters<MockTransportAdapter['createCommunitySubgroupCandidate']>
  ): ReturnType<MockTransportAdapter['createCommunitySubgroupCandidate']> {
    const [title, parentCommunityJid, creatorEvidence] = args;
    this.lastCommunityCandidateCreatorEvidence = creatorEvidence;
    const creatorWid = creatorEvidence.providerTargets.baileys;
    this.calls.push(`createCommunitySubgroupCandidate:${title}:${parentCommunityJid}:${creatorWid}`);
    return {
      chatId: 'mock-community-child@g.us',
      title,
      participants: {
        [creatorWid]: {
          isGroupCreator: false,
          isInviteV4Sent: false
        }
      },
      intendedParentCommunityJid: parentCommunityJid,
      requiredCreator: {
        identityId: creatorEvidence.identityId,
        participantWid: creatorWid,
        evidenceDigest: creatorEvidence.evidenceDigest
      }
    };
  }

  override async linkCommunityGroup(...args: Parameters<MockTransportAdapter['linkCommunityGroup']>): ReturnType<MockTransportAdapter['linkCommunityGroup']> {
    const [childGroupJid, parentCommunityJid] = args;
    this.linkCommunityGroupAttempts += 1;
    this.calls.push(`linkCommunityGroup:${childGroupJid}:${parentCommunityJid}`);
    await this.options.linkCommunityGroupGate;
    if (this.options.applyLinkBeforeError) {
      await super.linkCommunityGroup(...args);
      await this.options.onCommunityLinkApplied?.(childGroupJid, parentCommunityJid);
    }
    if (
      this.options.linkCommunityGroupError &&
      (
        this.options.linkCommunityGroupErrorAttempts === undefined ||
        this.linkCommunityGroupAttempts <= this.options.linkCommunityGroupErrorAttempts
      )
    ) {
      throw this.options.linkCommunityGroupError;
    }
    if (
      this.options.noopLinkCommunityGroup ||
      this.linkCommunityGroupAttempts <= (this.options.noopLinkCommunityGroupAttempts ?? 0)
    ) {
      return undefined;
    }
    if (this.options.applyLinkBeforeError) {
      return undefined;
    }
    await super.linkCommunityGroup(...args);
    await this.options.onCommunityLinkApplied?.(childGroupJid, parentCommunityJid);
  }

  override async unlinkCommunityGroup(...args: Parameters<MockTransportAdapter['unlinkCommunityGroup']>): ReturnType<MockTransportAdapter['unlinkCommunityGroup']> {
    const [childGroupJid, parentCommunityJid] = args;
    this.unlinkCommunityGroupAttempts += 1;
    this.calls.push(`unlinkCommunityGroup:${childGroupJid}:${parentCommunityJid}`);
    if (this.options.applyUnlinkBeforeError) {
      await super.unlinkCommunityGroup(...args);
      await this.options.onCommunityUnlinkApplied?.(childGroupJid, parentCommunityJid);
    }
    if (this.options.unlinkCommunityGroupError) {
      throw this.options.unlinkCommunityGroupError;
    }
    if (this.unlinkCommunityGroupAttempts <= (this.options.noopUnlinkCommunityGroupAttempts ?? 0)) {
      return undefined;
    }
    if (this.options.applyUnlinkBeforeError) {
      return undefined;
    }
    await super.unlinkCommunityGroup(...args);
    await this.options.onCommunityUnlinkApplied?.(childGroupJid, parentCommunityJid);
  }

  async requestPairingCode(phoneNumber?: string) {
    this.calls.push(`requestPairingCode:${phoneNumber ?? ''}`);
    return acceptedPairingCode('PAIR1234', 'test:accepted');
  }

  async unpair(): Promise<void> {
    this.calls.push('unpair');
  }

  override async getTransportStatus(): Promise<TransportStatusSnapshot> {
    if (!this.options.statusProviderId) {
      return super.getTransportStatus();
    }
    const ready = this.options.transportReady ?? true;
    const isWebFeature = this.options.statusProviderId === 'web';
    return {
      mode: 'hybrid',
      ...(ready && !isWebFeature ? { activeProviderId: this.options.statusProviderId } : {}),
      fallbackActive: false,
      components: [
        {
          providerId: this.options.statusProviderId,
          role: isWebFeature ? 'feature' : 'primary',
          ready,
          connected: this.options.transportConnected ?? ready,
          state: this.options.transportState ?? (ready ? 'ready' : 'starting'),
          ...(this.options.transportMessage ? { message: this.options.transportMessage } : {})
        }
      ]
    };
  }

  override async setGroupMemberTag(chatId: string, tag: string): Promise<void> {
    this.calls.push(`setGroupMemberTag:${chatId}:${tag}`);
    if (this.options.unavailableSetGroupMemberTag) {
      throw new TransportProviderUnavailableError('whatsapp-rust', 'not paired');
    }
    return super.setGroupMemberTag(chatId, tag);
  }

  override async pinMessage(messageId: string, durationSeconds: number): Promise<void> {
    this.calls.push(`pinMessage:${messageId}:${durationSeconds}`);
    if (this.options.pinMessageError) {
      throw this.options.pinMessageError;
    }
    return super.pinMessage(messageId, durationSeconds);
  }

  override async unpinMessage(messageId: string): Promise<void> {
    this.calls.push(`unpinMessage:${messageId}`);
    return super.unpinMessage(messageId);
  }
}

class RecordingGroupReadTransport extends RecordingTransport {
  override async getGroupMetadataSnapshot(
    chatId: string
  ): ReturnType<MockTransportAdapter['getGroupMetadataSnapshot']> {
    this.calls.push(`getGroupMetadataSnapshot:${chatId}`);
    return super.getGroupMetadataSnapshot(chatId);
  }

  override async getCommunityLinkedGroups(
    parentCommunityJid: string
  ): ReturnType<MockTransportAdapter['getCommunityLinkedGroups']> {
    this.calls.push(`getCommunityLinkedGroups:${parentCommunityJid}`);
    return super.getCommunityLinkedGroups(parentCommunityJid);
  }
}

class StableCommunityReadTransport extends RecordingGroupReadTransport {
  private readonly linkedParents = new Map<string, string>();

  observeLink(childGroupJid: string, parentCommunityJid: string): void {
    this.linkedParents.set(childGroupJid, parentCommunityJid);
  }

  observeUnlink(childGroupJid: string, parentCommunityJid: string): void {
    if (this.linkedParents.get(childGroupJid) === parentCommunityJid) {
      this.linkedParents.delete(childGroupJid);
    }
  }

  override async getGroupMetadataSnapshot(chatId: string) {
    this.calls.push(`getGroupMetadataSnapshot:${chatId}`);
    const linkedParent = this.linkedParents.get(chatId);
    return {
      chatId,
      ...(linkedParent ? { linkedParent } : {}),
      metadataKeys: linkedParent ? ['linkedParent'] : [],
      source: 'chat.groupMetadata' as const
    };
  }

  override async getCommunityLinkedGroups(parentCommunityJid: string) {
    this.calls.push(`getCommunityLinkedGroups:${parentCommunityJid}`);
    return [...this.linkedParents.entries()]
      .filter(([, parent]) => parent === parentCommunityJid)
      .map(([chatId]) => ({ chatId, displayName: chatId }));
  }
}

function pollVote(
  pollWaMsgId: string,
  voterWid: string,
  optionName: string | undefined,
  optionNumber: number | undefined
): PollVoteUpdate {
  const selectedOptions = optionName && optionNumber
    ? [{ name: optionName, number: optionNumber }]
    : [];
  return {
    pollWaMsgId,
    voterWid,
    selectedOptions,
    selectedOptionIds: [],
    selectedOptionNames: selectedOptions.flatMap((option) => option.name ? [option.name] : []),
    selectedOptionNumbers: selectedOptions.flatMap((option) => typeof option.number === 'number' ? [option.number] : [])
  };
}

class EventfulTransport extends RecordingTransport {
  async prepareLink(): Promise<void> {
    this.calls.push('prepareLink');
  }

  override async start(...args: Parameters<MockTransportAdapter['start']>): ReturnType<MockTransportAdapter['start']> {
    const [handlers] = args;
    this.calls.push('start');
    await handlers.onQrCode?.({
      value: 'qr-from-provider',
      receivedAt: '2026-06-30T00:00:00.000Z',
      matrix: ['01', '10']
    });
    await handlers.onPairingCode?.('PAIR1234');
  }
}
