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
  TransportPairingCodeNotAcknowledgedError,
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
  providers: readonly TransportProviderBinding[],
  options: Omit<TransportRouterOptions, 'groupControlGovernor'> &
    Partial<Pick<TransportRouterOptions, 'groupControlGovernor'>> = {}
) {
  return createPlatformTransportRouter(providers, {
    identityAddresses: testIdentityAddresses,
    ...options,
    groupControlGovernor: options.groupControlGovernor ?? createTestGroupControlGovernorRuntime()
  });
}

describe('createTransportRouter', () => {
  it('pins interactive group reads and forwards their deadline to the governor', async () => {
    const whatsmeow = new MockTransportAdapter();
    const fallback = new MockTransportAdapter();
    const whatsmeowMetadata = vi.spyOn(whatsmeow, 'getGroupMetadataSnapshot').mockRejectedValue(
      new TransportProviderUnavailableError('whatsmeow', 'temporarily unavailable')
    );
    const fallbackMetadata = vi.spyOn(fallback, 'getGroupMetadataSnapshot');
    const governor = createTestGroupControlGovernorRuntime();
    const governorRun = vi.spyOn(governor, 'run');
    const transport = createTransportRouter([{
      id: 'whatsmeow',
      adapter: whatsmeow,
      capabilities: transportCapabilitySet(['getGroupMetadataSnapshot'])
    }, {
      id: 'baileys',
      adapter: fallback,
      capabilities: transportCapabilitySet(['getGroupMetadataSnapshot'])
    }], {
      mode: 'hybrid',
      primaryProviderId: 'whatsmeow',
      groupControlGovernor: governor
    });
    const controller = new AbortController();

    await expect(transport.getGroupMetadataSnapshot('group@g.us', {
      requiredProviderId: 'whatsmeow',
      governorPriority: 'interactive',
      signal: controller.signal
    })).rejects.toBeInstanceOf(TransportProviderUnavailableError);

    expect(whatsmeowMetadata).toHaveBeenCalledOnce();
    expect(fallbackMetadata).not.toHaveBeenCalled();
    expect(governorRun).toHaveBeenCalledWith(
      'getGroupMetadataSnapshot',
      expect.any(Function),
      { priority: 'interactive', signal: controller.signal }
    );
  });

  it('never falls back when Poll Assistant operations require whatsmeow', async () => {
    const whatsmeow = new MockTransportAdapter();
    const fallback = new MockTransportAdapter();
    const whatsmeowText = vi.spyOn(whatsmeow, 'sendText').mockRejectedValue(
      new TransportProviderUnavailableError('whatsmeow', 'temporarily unavailable')
    );
    const fallbackText = vi.spyOn(fallback, 'sendText');
    const whatsmeowContact = vi.spyOn(whatsmeow, 'isKnownContact').mockRejectedValue(
      new TransportProviderUnavailableError('whatsmeow', 'temporarily unavailable')
    );
    const fallbackContact = vi.spyOn(fallback, 'isKnownContact').mockResolvedValue(true);
    const whatsmeowPoll = vi.spyOn(whatsmeow, 'sendPoll').mockRejectedValue(
      new TransportDeliveryError('provider response was lost', 'unknown', 'delivery_unknown')
    );
    const fallbackPoll = vi.spyOn(fallback, 'sendPoll');
    const whatsmeowSnapshot = vi.fn().mockRejectedValue(
      new TransportProviderUnavailableError('whatsmeow', 'temporarily unavailable')
    );
    const fallbackSnapshot = vi.fn().mockResolvedValue({
      participants: [],
      providerId: 'baileys',
      observedAt: new Date(),
      botWid: 'bot@mock'
    });
    const whatsmeowReleaseReceipt = vi.fn().mockRejectedValue(
      new TransportProviderUnavailableError('whatsmeow', 'temporarily unavailable')
    );
    const fallbackReleaseReceipt = vi.fn().mockResolvedValue(true);
    const whatsmeowReleaseReceiptsByOwner = vi.fn().mockRejectedValue(
      new TransportProviderUnavailableError('whatsmeow', 'temporarily unavailable')
    );
    const fallbackReleaseReceiptsByOwner = vi.fn().mockResolvedValue(2);
    const whatsmeowReactivateHistoryOwner = vi.fn().mockRejectedValue(
      new TransportProviderUnavailableError('whatsmeow', 'temporarily unavailable')
    );
    const fallbackReactivateHistoryOwner = vi.fn().mockResolvedValue(true);
    Object.assign(whatsmeow, {
      getGroupParticipantSnapshot: whatsmeowSnapshot,
      releasePollSendReceipt: whatsmeowReleaseReceipt,
      releasePollSendReceiptsByOwner: whatsmeowReleaseReceiptsByOwner,
      reactivatePollSendHistoryOwner: whatsmeowReactivateHistoryOwner
    });
    Object.assign(fallback, {
      getGroupParticipantSnapshot: fallbackSnapshot,
      releasePollSendReceipt: fallbackReleaseReceipt,
      releasePollSendReceiptsByOwner: fallbackReleaseReceiptsByOwner,
      reactivatePollSendHistoryOwner: fallbackReactivateHistoryOwner
    });
    const transport = createTransportRouter([{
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
    }, {
      id: 'baileys',
      adapter: fallback,
      capabilities: transportCapabilitySet([
        'sendText',
        'sendPoll',
        'isKnownContact',
        'getGroupParticipantSnapshot',
        'releasePollSendReceipt',
        'releasePollSendReceiptsByOwner',
        'reactivatePollSendHistoryOwner'
      ])
    }], { mode: 'hybrid', primaryProviderId: 'whatsmeow' });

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
    expect(fallbackText).not.toHaveBeenCalled();
    expect(fallbackPoll).not.toHaveBeenCalled();
    expect(fallbackContact).not.toHaveBeenCalled();
    expect(fallbackSnapshot).not.toHaveBeenCalled();
    expect(fallbackReleaseReceipt).not.toHaveBeenCalled();
    expect(fallbackReleaseReceiptsByOwner).not.toHaveBeenCalled();
    expect(fallbackReactivateHistoryOwner).not.toHaveBeenCalled();
  });

  it('rejects oversized documents before identity addressing or provider invocation', async () => {
    const provider = new MockTransportAdapter();
    const resolveDeliveryAddress = vi.fn(async (wid: string) => wid);
    const resolveGroupParticipantAddress = vi.fn(async (wid: string) => wid);
    const resolveMentionAddress = vi.fn(async (wid: string) => wid);
    const transport = createPlatformTransportRouter([{
      id: 'whatsmeow',
      adapter: provider,
      capabilities: transportCapabilitySet(['sendDocument'])
    }], {
      groupControlGovernor: createTestGroupControlGovernorRuntime(),
      mode: 'hybrid',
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
    const transport = createPlatformTransportRouter([{
      id: 'whatsmeow',
      adapter: provider,
      capabilities: transportCapabilitySet(['sendText'])
    }], {
      groupControlGovernor: createTestGroupControlGovernorRuntime(),
      mode: 'hybrid'
    });

    await expect(transport.sendText('user@c.us', 'private'))
      .rejects.toThrow('Transport method sendText requires IdentityAddressService.');
    expect(provider.sentMessages).toEqual([]);
  });

  it('maps private targets, pins, and mentions only through the authoritative service', async () => {
    const provider = new MockTransportAdapter();
    const resolveDeliveryAddress = vi.fn(async () => '10000000000027@lid');
    const resolveGroupParticipantAddress = vi.fn(async (wid: string) => wid);
    const resolveMentionAddress = vi.fn(async () => '351999000104@s.whatsapp.net');
    const transport = createPlatformTransportRouter([{
      id: 'whatsmeow',
      adapter: provider,
      capabilities: transportCapabilitySet(['sendText'])
    }], {
      groupControlGovernor: createTestGroupControlGovernorRuntime(),
      mode: 'hybrid',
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

  it('starts cleanup for every provider before waiting for a slow provider to stop', async () => {
    let releaseFeatureStop!: () => void;
    const featureStopGate = new Promise<void>((resolve) => {
      releaseFeatureStop = resolve;
    });
    const primary = new RecordingTransport('primary@mock');
    const webFeatures = new RecordingTransport('web@mock', { stopGate: featureStopGate });
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop']),
        eventMode: 'full'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop']),
        eventMode: 'full'
      }
    ], { mode: 'hybrid' });

    await transport.start({});
    const stopping = transport.stop();
    await vi.waitFor(() => expect(primary.calls).toContain('stop'));

    expect(webFeatures.calls).toContain('stop');
    releaseFeatureStop();
    await stopping;
  });

  it('routes stable calls to the primary provider and Web-only features to the Web provider', async () => {
    const primary = new RecordingTransport('primary@mock');
    const webFeatures = new RecordingTransport('web@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText', 'getCurrentBotWid', 'deleteChat']),
        eventMode: 'full'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'setGroupMemberTag', 'deleteChat']),
        eventMode: 'silent'
      }
    ]);
    const onReady = vi.fn();

    await transport.start({ onReady });
    expect(webFeatures.calls).toEqual([]);
    await transport.sendText('chat@g.us', 'hello');
    await transport.deleteChat('chat@g.us');
    expect(webFeatures.calls).toEqual([]);
    await transport.setGroupMemberTag('chat@g.us', 'speaker');

    expect(onReady).toHaveBeenCalledWith('primary@mock', { providerId: 'whatsmeow' });
    expect(primary.calls).toEqual(['start', 'sendText:chat@g.us:hello', 'deleteChat:chat@g.us']);
    expect(webFeatures.calls).toEqual(['start', 'setGroupMemberTag:chat@g.us:speaker']);
  });

  it('does not let a never-settling Web history probe occupy the stable group-control lane', async () => {
    let releaseHistoryProbe!: () => void;
    const historyProbeGate = new Promise<void>((resolve) => {
      releaseHistoryProbe = resolve;
    });
    const stable = new MockTransportAdapter('stable@mock');
    const webFeatures = new MockTransportAdapter('web@mock');
    const historyProbe = vi.spyOn(webFeatures, 'canSendGroupHistoryBundle').mockImplementation(async () => {
      await historyProbeGate;
      return true;
    });
    const stableParticipants = vi.spyOn(stable, 'getGroupParticipants').mockResolvedValue([]);
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: stable,
        capabilities: transportCapabilitySet(['start', 'stop', 'getGroupParticipants']),
        eventMode: 'full'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'canSendGroupHistoryBundle']),
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    await transport.start({});
    const pendingHistoryProbe = transport.canSendGroupHistoryBundle('chat@g.us');
    await vi.waitFor(() => expect(historyProbe).toHaveBeenCalledOnce());

    await expect(transport.getGroupParticipants('chat@g.us')).resolves.toEqual([]);
    expect(stableParticipants).toHaveBeenCalledOnce();

    releaseHistoryProbe();
    await expect(pendingHistoryProbe).resolves.toBe(true);
    await transport.stop();
  });

  it('keeps passive Web probe snapshots cheap and starts the provider for an explicit live check', async () => {
    const stable = new RecordingTransport('stable@mock');
    const webFeatures = new RecordingTransport('web@mock');
    const getPrivateProbeStatuses = vi.spyOn(webFeatures, 'getPrivateProbeStatuses');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: stable,
        capabilities: transportCapabilitySet(['start', 'stop', 'getGroupParticipants']),
        eventMode: 'full'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'getPrivateProbeStatuses']),
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    await transport.start({});
    await expect(transport.getPrivateProbeStatuses?.()).resolves.toMatchObject({
      sessionReadyState: 'mock'
    });

    expect(getPrivateProbeStatuses).toHaveBeenCalledOnce();
    expect(webFeatures.calls).toEqual([]);
    await transport.getPrivateProbeStatuses?.({ startIfIdle: true });
    expect(webFeatures.calls).toContain('start');
    expect(getPrivateProbeStatuses).toHaveBeenCalledTimes(2);
    await transport.stop();
  });

  it('falls through incomplete whatsmeow and Baileys readback before accepting complete Web coverage', async () => {
    const primary = new RecordingTransport('primary@mock', {
      pollVotes: [],
      pollCoverage: 'incomplete'
    });
    const baileysFeatures = new RecordingTransport('baileys@mock', {
      pollVotes: [pollVote('poll-1', 'ignored@c.us', '1) Going', 1)],
      pollCoverage: 'incomplete'
    });
    const webFeatures = new RecordingTransport('web@mock', {
      pollVotes: [pollVote('poll-1', 'voter@c.us', '1) Going', 1)]
    });
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'getPollVotes']),
        eventMode: 'full'
      },
      {
        id: 'baileys',
        adapter: baileysFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'getPollVotes']),
        eventMode: 'silent'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'getPollVotes']),
        kind: 'web',
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    await transport.start({});

    await expect(transport.getPollVotes('poll-1')).resolves.toEqual({
      pollWaMsgId: 'poll-1',
      coverage: 'complete',
      source: 'web@mock',
      votes: [pollVote('poll-1', 'voter@c.us', '1) Going', 1)]
    });
    expect(primary.calls).toEqual(['start', 'getPollVotes:poll-1']);
    expect(baileysFeatures.calls).toEqual(['start', 'getPollVotes:poll-1']);
    expect(webFeatures.calls).toEqual(['start', 'getPollVotes:poll-1']);
  });

  it('falls back to a started socket feature provider for empty private primary history', async () => {
    const primary = new RecordingTransport('primary@mock');
    const baileysFeatures = new RecordingTransport('baileys@mock');
    baileysFeatures.seedChatMessages('alice@s.whatsapp.net', [
      message({
        id: 'baileys-private-msg',
        chatId: 'alice@s.whatsapp.net',
        authorWid: 'alice@s.whatsapp.net',
        senderWid: 'alice@s.whatsapp.net',
        body: 'from baileys history',
        context: 'private'
      })
    ]);
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'getChatMessages']),
        eventMode: 'full'
      },
      {
        id: 'baileys',
        adapter: baileysFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'getChatMessages']),
        eagerStart: true,
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    await transport.start({});

    await expect(transport.getChatMessages('alice@s.whatsapp.net', { limit: 20 })).resolves.toMatchObject([
      { id: 'baileys-private-msg', body: 'from baileys history' }
    ]);
    expect(primary.calls).toEqual(['start', 'getChatMessages:alice@s.whatsapp.net:20']);
    expect(baileysFeatures.calls).toEqual(['start', 'getChatMessages:alice@s.whatsapp.net:20']);
  });

  it('does not start an idle feature provider to read back empty private primary history', async () => {
    const primary = new RecordingTransport('primary@mock');
    const idleFeatures = new RecordingTransport('feature@mock');
    idleFeatures.seedChatMessages('alice@s.whatsapp.net', [
      message({ id: 'idle-private-msg', chatId: 'alice@s.whatsapp.net', body: 'idle', context: 'private' })
    ]);
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'getChatMessages']),
        eventMode: 'full'
      },
      {
        id: 'baileys',
        adapter: idleFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'getChatMessages']),
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    await transport.start({});

    await expect(transport.getChatMessages('alice@s.whatsapp.net', { limit: 20 })).resolves.toEqual([]);
    expect(idleFeatures.calls).toEqual([]);
  });

  it('does not use feature readback for empty group primary history', async () => {
    const primary = new RecordingTransport('primary@mock');
    const baileysFeatures = new RecordingTransport('baileys@mock');
    baileysFeatures.seedChatMessages('group@g.us', [
      message({ id: 'baileys-group-msg', chatId: 'group@g.us', body: 'group from baileys', context: 'group' })
    ]);
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'getChatMessages']),
        eventMode: 'full'
      },
      {
        id: 'baileys',
        adapter: baileysFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'getChatMessages']),
        eagerStart: true,
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    await transport.start({});

    await expect(transport.getChatMessages('group@g.us', { limit: 20 })).resolves.toEqual([]);
    expect(primary.calls).toEqual(['start', 'getChatMessages:group@g.us:20']);
    expect(baileysFeatures.calls).toEqual(['start']);
    await expect(transport.getChatMessages('group@g.us', { limit: 20, requiredProviderId: 'baileys' }))
      .resolves.toMatchObject([{ id: 'baileys-group-msg' }]);
    expect(primary.calls).toEqual(['start', 'getChatMessages:group@g.us:20']);
    expect(baileysFeatures.calls).toEqual(['start', 'getChatMessages:group@g.us:20']);
  });

  it('merges poll vote snapshots by voter and lets WhatsApp Web refresh primary cache entries', async () => {
    const stalePrimaryVote = pollVote('poll-1', 'voter@c.us', undefined, undefined);
    const currentWebVote = pollVote('poll-1', 'voter@c.us', '1) Going', 1);
    const otherWebVote = pollVote('poll-1', 'other@c.us', '2) Maybe', 2);
    const primary = new RecordingTransport('primary@mock', {
      pollVotes: [stalePrimaryVote],
      pollCoverage: 'incomplete'
    });
    const webFeatures = new RecordingTransport('web@mock', {
      pollVotes: [currentWebVote, otherWebVote]
    });
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'getPollVotes']),
        eventMode: 'full'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'getPollVotes']),
        kind: 'web',
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    await transport.start({});

    await expect(transport.getPollVotes('poll-1')).resolves.toEqual({
      pollWaMsgId: 'poll-1',
      coverage: 'complete',
      source: 'web@mock',
      votes: [currentWebVote, otherWebVote]
    });
  });

  it('keeps unsupported optional methods absent', () => {
    const primary = new RecordingTransport('primary@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      }
    ]);

    expect(transport.requestPairingCode).toBeUndefined();
  });

  it('routes provider-specific pairing code requests to the selected provider', async () => {
    const primary = new RecordingTransport('primary@mock');
    const webFeatures = new RecordingTransport('web@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'requestPairingCode']),
        eventMode: 'silent'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'requestPairingCode']),
        eventMode: 'full'
      }
    ], { mode: 'hybrid' });

    const code = await transport.requestProviderPairingCode?.('whatsmeow', '+351 999 000 111');

    expect(code).toBe('PAIR1234');
    expect(primary.calls).toEqual(['requestPairingCode:+351 999 000 111']);
    expect(webFeatures.calls).toEqual([]);
  });

  it('rejects provider-specific pairing codes without upstream acceptance', async () => {
    const unacknowledged = new UnacknowledgedPairingTransport('primary@mock');
    const transport = createTransportRouter([
      {
        id: 'baileys',
        adapter: unacknowledged,
        capabilities: transportCapabilitySet(['start', 'stop', 'requestPairingCode']),
        eventMode: 'full'
      }
    ], { mode: 'hybrid', primaryProviderId: 'baileys' });

    await expect(transport.requestProviderPairingCode?.('baileys', '+351 999 000 111')).rejects.toBeInstanceOf(
      TransportPairingCodeNotAcknowledgedError
    );
  });

  it('can request a provider-specific Web pairing code without exposing generic hybrid pairing', async () => {
    const primary = new RecordingTransport('primary@mock');
    const webFeatures = new RecordingTransport('web@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'setGroupMemberTag']),
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    const code = await transport.requestProviderPairingCode?.('web', '+351 999 000 111');

    expect(transport.requestPairingCode).toBeUndefined();
    expect(code).toBe('PAIR1234');
    expect(webFeatures.calls).toEqual(['start', 'requestPairingCode:+351 999 000 111']);
    expect(primary.calls).toEqual([]);
  });

  it('requests a pairing code while an interactive feature provider is waiting for authentication', async () => {
    let releaseStart!: () => void;
    const startGate = new Promise<void>((resolve) => {
      releaseStart = resolve;
    });
    const primary = new RecordingTransport('primary@mock');
    const webFeatures = new RecordingTransport('web@mock', { startGate });
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'requestPairingCode']),
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    await transport.start({});
    const qrSetup = transport.requestProviderQrCode?.('web');
    await vi.waitFor(() => expect(webFeatures.calls).toContain('start'));

    await expect(transport.requestProviderPairingCode?.('web', '+351 999 000 111')).resolves.toBe('PAIR1234');
    expect(webFeatures.calls).toContain('requestPairingCode:+351 999 000 111');

    releaseStart();
    await qrSetup;
    await transport.stop();
  });

  it('starts provider QR setup through the selected feature provider without stopping the primary provider', async () => {
    const primary = new RecordingTransport('primary@mock');
    const webFeatures = new EventfulTransport('web@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'requestPairingCode']),
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });
    const onQrCode = vi.fn();
    await transport.start({ onQrCode });
    await transport.requestProviderPairingCode?.('web', '+351 999 000 111');

    await transport.requestProviderQrCode?.('web');

    expect(onQrCode).toHaveBeenCalledTimes(1);
    expect(onQrCode).toHaveBeenCalledWith(expect.objectContaining({
      value: 'qr-from-provider',
      providerId: 'web'
    }));
    expect(primary.calls).toEqual(['start']);
    expect(webFeatures.calls).toEqual(['start', 'requestPairingCode:+351 999 000 111', 'stop', 'prepareLink', 'start']);
  });

  it('rejects provider-specific QR setup for the primary provider', async () => {
    const primary = new RecordingTransport('primary@mock');
    const webFeatures = new EventfulTransport('web@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'requestPairingCode']),
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    await transport.start({});

    await expect(transport.requestProviderQrCode?.('whatsmeow')).rejects.toThrow('non-primary providers');
    expect(primary.calls).toEqual(['start']);
    expect(webFeatures.calls).toEqual([]);
  });

  it('routes provider-specific unpair requests to the selected provider', async () => {
    const primary = new RecordingTransport('primary@mock');
    const webFeatures = new RecordingTransport('web@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'setGroupMemberTag']),
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    await transport.requestProviderUnpair?.('web');

    expect(webFeatures.calls).toEqual(['start', 'unpair']);
    expect(primary.calls).toEqual([]);
  });

  it('tags full-provider QR and pairing-code events with the provider id', async () => {
    const primary = new EventfulTransport('primary@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop']),
        eventMode: 'full'
      }
    ], { mode: 'hybrid', primaryProviderId: 'whatsmeow' });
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
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      }
    ]);

    await expect(transport.setGroupMemberTag('chat@g.us', 'speaker')).rejects.toBeInstanceOf(TransportCapabilityError);
  });

  it('falls back to a lower-ranked catalogued provider when the primary provider is unavailable', async () => {
    const primary = new RecordingTransport('primary@mock', { unavailableSendText: true });
    const webFeatures = new RecordingTransport('web@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'silent'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    await expect(transport.sendText('chat@g.us', 'hello')).resolves.toMatchObject({
      messageId: 'true_chat@g.us_mock-text-1_web@mock'
    });

    expect(primary.calls).toEqual(['sendText:chat@g.us:hello']);
    expect(webFeatures.calls).toEqual(['start', 'sendText:chat@g.us:hello']);
  });

  it('applies method provider preferences before the default provider order', async () => {
    const primary = new RecordingTransport('primary@mock');
    const webFeatures = new RecordingTransport('web@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'silent'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        kind: 'web',
        eventMode: 'silent'
      }
    ], {
      groupControlGovernor: createTestGroupControlGovernorRuntime(),
      mode: 'hybrid',
      methodPolicy: {
        preferences: {
          sendText: ['web', 'whatsmeow']
        }
      }
    });

    await expect(transport.sendText('chat@g.us', 'hello')).resolves.toMatchObject({
      messageId: 'true_chat@g.us_mock-text-1_web@mock'
    });

    expect(primary.calls).toEqual([]);
    expect(webFeatures.calls).toEqual(['start', 'sendText:chat@g.us:hello']);
  });

  it('ignores provider policy that attempts to disable or redirect whatsmeow-owned community reads', async () => {
    const whatsmeow = new RecordingGroupReadTransport('whatsmeow@mock');
    const baileys = new RecordingGroupReadTransport('baileys@mock');
    await whatsmeow.linkCommunityGroup('child@g.us', 'community@g.us');
    await baileys.linkCommunityGroup('child@g.us', 'wrong-community@g.us');
    whatsmeow.calls.length = 0;
    baileys.calls.length = 0;
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: whatsmeow,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'getGroupMetadataSnapshot',
          'getCommunityLinkedGroups'
        ]),
        eventMode: 'full'
      },
      {
        id: 'baileys',
        adapter: baileys,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'getGroupMetadataSnapshot',
          'getCommunityLinkedGroups'
        ]),
        eventMode: 'silent'
      }
    ], {
      groupControlGovernor: createTestGroupControlGovernorRuntime(),
      mode: 'hybrid',
      methodPolicy: {
        disabled: {
          whatsmeow: ['getGroupMetadataSnapshot', 'getCommunityLinkedGroups']
        },
        preferences: {
          getGroupMetadataSnapshot: ['baileys', 'whatsmeow'],
          getCommunityLinkedGroups: ['baileys', 'whatsmeow']
        }
      }
    });

    await transport.start({});
    await expect(transport.getGroupMetadataSnapshot('child@g.us')).resolves.toMatchObject({
      chatId: 'child@g.us',
      linkedParent: 'community@g.us'
    });
    await expect(transport.getCommunityLinkedGroups('community@g.us')).resolves.toEqual([
      expect.objectContaining({ chatId: 'child@g.us' })
    ]);
    await transport.stop();

    expect(whatsmeow.calls).toEqual([
      'start',
      'getGroupMetadataSnapshot:child@g.us',
      'getCommunityLinkedGroups:community@g.us',
      'stop'
    ]);
    expect(baileys.calls).toEqual([]);
  });

  it('removes disabled provider methods from routing candidates', async () => {
    const primary = new RecordingTransport('primary@mock', { unavailableSendText: true });
    const webFeatures = new RecordingTransport('web@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'silent'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        kind: 'web',
        eventMode: 'silent'
      }
    ], {
      mode: 'hybrid',
      methodPolicy: {
        disabled: {
          web: ['sendText']
        }
      }
    });

    await expect(transport.sendText('chat@g.us', 'hello')).rejects.toBeInstanceOf(TransportProviderUnavailableError);

    expect(primary.calls).toEqual(['sendText:chat@g.us:hello']);
    expect(webFeatures.calls).toEqual([]);
  });

  it('falls back to Baileys only when the primary createGroup provider is unavailable before dispatch', async () => {
    const primary = new RecordingTransport('primary@mock', {
      createGroupError: new TransportProviderUnavailableError(
        'whatsmeow',
        'Whatsmeow was unavailable before createGroup dispatch.'
      )
    });
    const baileysFeatures = new RecordingTransport('baileys@mock');
    const resolveGroupParticipantAddress = vi.fn(async (
      wid: string,
      providerId: TransportProviderRuntimeId
    ) => providerId === 'baileys' ? 'voter@s.whatsapp.net' : wid);
    const transport = createPlatformTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'createGroup']),
        eventMode: 'full'
      },
      {
        id: 'baileys',
        adapter: baileysFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'createGroup']),
        eventMode: 'silent'
      }
    ], {
      groupControlGovernor: createTestGroupControlGovernorRuntime(),
      mode: 'hybrid',
      identityAddresses: {
        resolveDeliveryAddress: async (wid) => wid,
        resolveGroupParticipantAddress,
        resolveMentionAddress: async (wid) => wid
      }
    });

    await expect(transport.createGroup('Event Crew', ['voter@lid'], {
      autoSendInviteV4: true
    })).resolves.toMatchObject({
      chatId: 'mock-created-group-1@g.us',
      title: 'Event Crew',
      participants: {
        'voter@s.whatsapp.net': {
          statusCode: 200
        }
      }
    });

    expect(primary.calls).toEqual(['createGroup:Event Crew:voter@lid']);
    expect(baileysFeatures.calls).toEqual(['start', 'createGroup:Event Crew:voter@s.whatsapp.net']);
    expect(resolveGroupParticipantAddress.mock.calls).toEqual([
      ['voter@lid', 'whatsmeow'],
      ['voter@lid', 'baileys']
    ]);
  });

  it('does not replay an outcome-unknown createGroup failure through another socket', async () => {
    const ambiguous = new Error('WhatsApp createGroup failed after its response was lost.');
    const primary = new RecordingTransport('primary@mock', {
      createGroupError: ambiguous
    });
    const secondary = new RecordingTransport('secondary@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'createGroup']),
        eventMode: 'full'
      },
      {
        id: 'baileys',
        adapter: secondary,
        capabilities: transportCapabilitySet(['start', 'stop', 'createGroup']),
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    await expect(transport.createGroup('Event Crew', [])).rejects.toBe(ambiguous);
    expect(primary.calls).toEqual(['createGroup:Event Crew:']);
    expect(secondary.calls).toEqual([]);
    await transport.stop();
  });

  it('routes creator-only community subgroup candidate creation exclusively to whatsmeow without re-projecting IAS evidence', async () => {
    const whatsmeowOwner = new RecordingTransport('whatsmeow@mock');
    const baileys = new RecordingTransport('baileys@mock');
    const resolveGroupParticipantAddress = vi.fn(async (wid: string, providerId: TransportProviderRuntimeId) =>
      providerId === 'whatsmeow' && wid === 'member@lid' ? 'member@s.whatsapp.net' : wid
    );
    const resolveDeliveryAddress = vi.fn(async (wid: string) => wid);
    const creatorEvidence = participantEvidence({
      identityId: 'member-id',
      phoneWid: '351999000111@s.whatsapp.net',
      lidWid: '100000000000001@lid'
    });
    const transport = createPlatformTransportRouter([
      {
        id: 'whatsmeow',
        adapter: whatsmeowOwner,
        capabilities: transportCapabilitySet(['start', 'stop', 'createCommunitySubgroupCandidate']),
        eventMode: 'full'
      },
      {
        id: 'baileys',
        adapter: baileys,
        capabilities: transportCapabilitySet(['start', 'stop', 'createCommunitySubgroupCandidate']),
        eventMode: 'silent'
      }
    ], {
      groupControlGovernor: createTestGroupControlGovernorRuntime(),
      mode: 'hybrid',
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
    expect(baileys.calls).toEqual([]);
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
    const transport = createPlatformTransportRouter([{
      id: 'baileys',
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
    }], {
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
    expect(resolveGroupParticipantAddress.mock.calls.every(([, providerId]) => providerId === 'baileys')).toBe(true);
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
    const transport = createPlatformTransportRouter([{
      id: 'whatsmeow',
      adapter: provider,
      capabilities: transportCapabilitySet([
        'claimRequiredGroupCreatorAdd',
        'addRequiredGroupCreatorOnce'
      ])
    }], {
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
    const transport = createPlatformTransportRouter([{
      id: 'whatsmeow',
      adapter: provider,
      capabilities: transportCapabilitySet([
        'probeCommunitySubgroupLink',
        'rearmNeverAttemptedCommunitySubgroupLink',
        'clearCommunityPendingInviteV4Participants',
        'linkCommunityGroup'
      ])
    }], {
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
    const baileys = new RecordingTransport('baileys@mock');
    const webFeatures = new RecordingTransport('web@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: whatsmeowOwner,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'getGroupMetadataSnapshot',
          'getCommunityLinkedGroups',
          'linkCommunityGroup',
          'unlinkCommunityGroup'
        ]),
        eventMode: 'full'
      },
      {
        id: 'baileys',
        adapter: baileys,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'linkCommunityGroup',
          'unlinkCommunityGroup'
        ]),
        eventMode: 'silent'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'linkCommunityGroup',
          'unlinkCommunityGroup'
        ]),
        kind: 'web',
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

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
    expect(baileys.calls).toEqual([]);
    expect(webFeatures.calls).toEqual([]);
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
    const baileys = new RecordingTransport('baileys@mock');
    const webFeatures = new RecordingTransport('web@mock');
    await whatsmeowOwner.linkCommunityGroup('child@g.us', 'community@g.us');
    whatsmeowOwner.calls.length = 0;
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: whatsmeowOwner,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'getGroupMetadataSnapshot',
          'getCommunityLinkedGroups',
          'linkCommunityGroup',
          'unlinkCommunityGroup'
        ]),
        eventMode: 'full'
      },
      {
        id: 'baileys',
        adapter: baileys,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'linkCommunityGroup',
          'unlinkCommunityGroup'
        ]),
        eventMode: 'silent'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'linkCommunityGroup',
          'unlinkCommunityGroup'
        ]),
        kind: 'web',
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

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
    expect(baileys.calls).toEqual([]);
    expect(webFeatures.calls).toEqual([]);
  });

  it('does not consult Baileys while invoking a whatsmeow-owned community mutation', async () => {
    const baileys = new RecordingTransport('baileys@mock');
    await baileys.linkCommunityGroup('child@g.us', 'community@g.us');
    baileys.calls.length = 0;
    const whatsmeowOwner = new RecordingTransport('whatsmeow@mock', {
      noopLinkCommunityGroup: true
    });
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: whatsmeowOwner,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'linkCommunityGroup',
          'unlinkCommunityGroup',
          'getGroupMetadataSnapshot',
          'getCommunityLinkedGroups'
        ]),
        eventMode: 'full'
      },
      {
        id: 'baileys',
        adapter: baileys,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'linkCommunityGroup',
          'unlinkCommunityGroup',
          'getGroupMetadataSnapshot',
          'getCommunityLinkedGroups'
        ]),
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    await transport.start({});
    await expect(
      transport.linkCommunityGroup('child@g.us', 'community@g.us')
    ).resolves.toBeUndefined();
    await transport.stop();

    expect(whatsmeowOwner.calls).toEqual([
      'start',
      'linkCommunityGroup:child@g.us:community@g.us',
      'stop'
    ]);
    // Baileys is a lazy feature provider: any consultation would have started it.
    expect(baileys.calls).toEqual([]);
  });

  it('returns the whatsmeow owner result without reconstructing link verification in the router', async () => {
    vi.useFakeTimers();
    // One whatsmeow adapter owns the link and serves the stable reads, so any router verification read shows in its calls.
    const whatsmeowOwner = new StableCommunityReadTransport('whatsmeow@mock', {
      noopLinkCommunityGroup: true
    });
    const baileys = new RecordingTransport('baileys@mock');
    const webFeatures = new RecordingTransport('web@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: whatsmeowOwner,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'getGroupMetadataSnapshot',
          'getCommunityLinkedGroups',
          'linkCommunityGroup',
          'unlinkCommunityGroup'
        ]),
        eventMode: 'full'
      },
      {
        id: 'baileys',
        adapter: baileys,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'linkCommunityGroup',
          'unlinkCommunityGroup'
        ]),
        eventMode: 'silent'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'linkCommunityGroup',
          'unlinkCommunityGroup'
        ]),
        kind: 'web',
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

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
    expect(baileys.calls).toEqual([]);
    expect(webFeatures.calls).toEqual([]);
  });

  it('does not hot-reissue a whatsmeow community link after an explicit rate limit', async () => {
    vi.useFakeTimers();
    const rateLimit = Object.assign(new Error('rate-overlimit'), { data: 429 });
    // One whatsmeow adapter owns the link and serves the stable reads, so any router readback shows in its calls.
    const whatsmeowOwner = new StableCommunityReadTransport('whatsmeow@mock', {
      linkCommunityGroupError: rateLimit
    });
    const baileys = new RecordingTransport('baileys@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: whatsmeowOwner,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'getGroupMetadataSnapshot',
          'getCommunityLinkedGroups',
          'linkCommunityGroup'
        ]),
        eventMode: 'full'
      },
      {
        id: 'baileys',
        adapter: baileys,
        capabilities: transportCapabilitySet(['start', 'stop', 'linkCommunityGroup']),
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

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
    expect(baileys.calls).toEqual([]);
  });

  it('serializes community mutations across providers while ordinary sends remain available', async () => {
    let releaseLink!: () => void;
    const linkGate = new Promise<void>((resolve) => {
      releaseLink = resolve;
    });
    // whatsmeow owns the community mutations and serves the stable reads; the ordinary send goes
    // through Baileys, so the mutation and the send still run on different providers.
    const whatsmeowOwner: StableCommunityReadTransport = new StableCommunityReadTransport('whatsmeow@mock', {
      linkCommunityGroupGate: linkGate,
      onCommunityLinkApplied: (childGroupJid, parentCommunityJid) =>
        whatsmeowOwner.observeLink(childGroupJid, parentCommunityJid),
      onCommunityUnlinkApplied: (childGroupJid, parentCommunityJid) =>
        whatsmeowOwner.observeUnlink(childGroupJid, parentCommunityJid)
    });
    const baileys = new RecordingTransport('baileys@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: whatsmeowOwner,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'getGroupMetadataSnapshot',
          'getCommunityLinkedGroups',
          'linkCommunityGroup',
          'unlinkCommunityGroup'
        ]),
        eventMode: 'full'
      },
      {
        id: 'baileys',
        adapter: baileys,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'sendText',
          'linkCommunityGroup',
          'unlinkCommunityGroup'
        ]),
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    await transport.start({});
    const linking = transport.linkCommunityGroup('child@g.us', 'community@g.us');
    await vi.waitFor(() => expect(whatsmeowOwner.calls).toContain(
      'linkCommunityGroup:child@g.us:community@g.us'
    ));
    const unlinking = transport.unlinkCommunityGroup('child@g.us', 'community@g.us');

    await expect(transport.sendText('other@g.us', 'unrelated')).resolves.toBeDefined();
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
    expect(baileys.calls).toContain('sendText:other@g.us:unrelated');
    expect(baileys.calls.filter((call) =>
      call.startsWith('linkCommunityGroup:') || call.startsWith('unlinkCommunityGroup:')
    )).toEqual([]);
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
    const transport = createTransportRouter([{
      id: 'whatsmeow',
      adapter: provider,
      capabilities: transportCapabilitySet(['start', 'stop', 'addParticipant']),
      eventMode: 'full'
    }], {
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
    const transport = createTransportRouter([{
      id: 'whatsmeow',
      adapter: provider,
      capabilities: transportCapabilitySet(['start', 'stop', 'addParticipant']),
      eventMode: 'full'
    }]);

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
    const transport = createTransportRouter([{
      id: 'whatsmeow',
      adapter: provider,
      capabilities: transportCapabilitySet(['start', 'stop']),
      eventMode: 'full'
    }], {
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
    const baileys = new RecordingTransport('baileys@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: whatsmeowOwner,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'getGroupMetadataSnapshot',
          'getCommunityLinkedGroups',
          'linkCommunityGroup'
        ]),
        eventMode: 'full'
      },
      {
        id: 'baileys',
        adapter: baileys,
        capabilities: transportCapabilitySet(['start', 'stop', 'linkCommunityGroup']),
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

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
    expect(baileys.calls).toEqual([]);
  });

  it('normalizes a raw structured feature-provider 429 and defers a different governed mutation', async () => {
    const rawRateLimit = { response: { status: 429 } };
    const provider = new MockTransportAdapter();
    const setTag = vi.spyOn(provider, 'setGroupMemberTag').mockRejectedValueOnce(rawRateLimit);
    const setPicture = vi.spyOn(provider, 'setGroupPicture');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: new MockTransportAdapter(),
        capabilities: transportCapabilitySet(['start', 'stop']),
        eventMode: 'full'
      },
      {
        id: 'web',
        adapter: provider,
        capabilities: transportCapabilitySet(['start', 'stop', 'setGroupMemberTag', 'setGroupPicture']),
        kind: 'web',
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    await expect(transport.setGroupMemberTag('first@g.us', 'speaker')).rejects.toMatchObject({
      code: 'rate_overlimit',
      providerId: 'web',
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
    const baileys = new RecordingTransport('baileys@mock');
    const webFeatures = new RecordingTransport('web@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: whatsmeowOwner,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'getGroupMetadataSnapshot',
          'getCommunityLinkedGroups',
          'linkCommunityGroup'
        ]),
        eventMode: 'full'
      },
      {
        id: 'baileys',
        adapter: baileys,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'linkCommunityGroup'
        ]),
        eventMode: 'silent'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'linkCommunityGroup'
        ]),
        kind: 'web',
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    await transport.start({});
    await expect(transport.linkCommunityGroup('child@g.us', 'community@g.us')).rejects.toThrow(
      'request aborted after mutation'
    );
    await transport.stop();

    expect(whatsmeowOwner.calls).toEqual(['start', 'linkCommunityGroup:child@g.us:community@g.us', 'stop']);
    expect(baileys.calls).toEqual([]);
    expect(webFeatures.calls).toEqual([]);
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
    const baileys = new RecordingTransport('baileys@mock');
    const webFeatures = new RecordingTransport('web@mock');
    await whatsmeowOwner.linkCommunityGroup('child@g.us', 'community@g.us');
    whatsmeowOwner.calls.length = 0;
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: whatsmeowOwner,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'getGroupMetadataSnapshot',
          'getCommunityLinkedGroups',
          'linkCommunityGroup',
          'unlinkCommunityGroup'
        ]),
        eventMode: 'full'
      },
      {
        id: 'baileys',
        adapter: baileys,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'linkCommunityGroup',
          'unlinkCommunityGroup'
        ]),
        eventMode: 'silent'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'linkCommunityGroup',
          'unlinkCommunityGroup'
        ]),
        kind: 'web',
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    await transport.start({});
    await expect(transport.unlinkCommunityGroup('child@g.us', 'community@g.us')).rejects.toThrow(
      'request aborted after mutation'
    );
    await transport.stop();

    expect(whatsmeowOwner.calls).toEqual(['start', 'unlinkCommunityGroup:child@g.us:community@g.us', 'stop']);
    expect(baileys.calls).toEqual([]);
    expect(webFeatures.calls).toEqual([]);
  });

  it('ignores provider policy that attempts to disable or redirect whatsmeow-owned community links', async () => {
    const whatsmeowOwner: StableCommunityReadTransport = new StableCommunityReadTransport('whatsmeow@mock', {
      onCommunityLinkApplied: (childGroupJid, parentCommunityJid) =>
        whatsmeowOwner.observeLink(childGroupJid, parentCommunityJid)
    });
    const baileys = new RecordingTransport('baileys@mock');
    const webFeatures = new RecordingTransport('web@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: whatsmeowOwner,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'getGroupMetadataSnapshot',
          'getCommunityLinkedGroups',
          'linkCommunityGroup'
        ]),
        eventMode: 'full'
      },
      {
        id: 'baileys',
        adapter: baileys,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'linkCommunityGroup'
        ]),
        eventMode: 'silent'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet([
          'start',
          'stop',
          'linkCommunityGroup'
        ]),
        kind: 'web',
        eventMode: 'silent'
      }
    ], {
      mode: 'hybrid',
      methodPolicy: {
        disabled: {
          whatsmeow: ['linkCommunityGroup']
        },
        preferences: {
          linkCommunityGroup: ['web', 'baileys']
        }
      }
    });

    await transport.start({});
    await expect(transport.linkCommunityGroup('child@g.us', 'community@g.us')).resolves.toBeUndefined();
    await transport.stop();

    expect(whatsmeowOwner.calls).toEqual(['start', 'linkCommunityGroup:child@g.us:community@g.us', 'stop']);
    expect(baileys.calls).toEqual([]);
    expect(webFeatures.calls).toEqual([]);
  });

  it('tries the next catalogued provider when a higher-ranked feature provider is unavailable', async () => {
    const primary = new RecordingTransport('primary@mock');
    const secondarySocket = new RecordingTransport('secondary@mock', { unavailableSetGroupMemberTag: true });
    const webFeatures = new RecordingTransport('web@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'setGroupMemberTag']),
        kind: 'web',
        primaryEligible: false,
        eventMode: 'silent'
      },
      {
        id: 'whatsapp-rust',
        adapter: secondarySocket,
        capabilities: transportCapabilitySet(['start', 'stop', 'setGroupMemberTag']),
        kind: 'socket',
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    await expect(transport.setGroupMemberTag('chat@g.us', 'speaker')).resolves.toBeUndefined();

    expect(primary.calls).toEqual([]);
    expect(secondarySocket.calls).toEqual(['start', 'setGroupMemberTag:chat@g.us:speaker']);
    expect(webFeatures.calls).toEqual(['start', 'setGroupMemberTag:chat@g.us:speaker']);
  });

  it('routes pinning exclusively to the fixed whatsmeow owner', async () => {
    const whatsmeow = new RecordingTransport('whatsmeow@mock');
    const baileys = new RecordingTransport('baileys@mock');
    const web = new RecordingTransport('web@mock');
    const messageId = 'false_group@g.us_message-1_user@lid';
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: whatsmeow,
        capabilities: transportCapabilitySet(['start', 'stop', 'pinMessage', 'unpinMessage']),
        eventMode: 'full'
      },
      {
        id: 'baileys',
        adapter: baileys,
        capabilities: transportCapabilitySet(['start', 'stop', 'pinMessage', 'unpinMessage']),
        eventMode: 'silent'
      },
      {
        id: 'web',
        adapter: web,
        capabilities: transportCapabilitySet(['start', 'stop', 'pinMessage', 'unpinMessage']),
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    await transport.start({});
    await expect(transport.pinMessage(messageId, 86400)).resolves.toBeUndefined();
    await expect(transport.unpinMessage(messageId)).resolves.toBeUndefined();

    expect(whatsmeow.calls).toEqual([
      'start',
      `pinMessage:${messageId}:86400`,
      `unpinMessage:${messageId}`
    ]);
    expect(baileys.calls).toEqual([]);
    expect(web.calls).toEqual([]);
  });

  it('does not fall back from a whatsmeow pin rejection', async () => {
    const rejection = new Error('WhatsApp rejected pin: bot is not admin');
    const whatsmeow = new RecordingTransport('whatsmeow@mock', { pinMessageError: rejection });
    const web = new RecordingTransport('web@mock');
    const messageId = 'false_group@g.us_message-1_user@lid';
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: whatsmeow,
        capabilities: transportCapabilitySet(['start', 'stop', 'pinMessage']),
        eventMode: 'full'
      },
      {
        id: 'web',
        adapter: web,
        capabilities: transportCapabilitySet(['start', 'stop', 'pinMessage']),
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    await transport.start({});
    await expect(transport.pinMessage(messageId, 86400)).rejects.toThrow('not admin');
    expect(whatsmeow.calls).toEqual(['start', `pinMessage:${messageId}:86400`]);
    expect(web.calls).toEqual([]);
  });


  it('does not fall back from real provider operation errors', async () => {
    const primary = new RecordingTransport('primary@mock', { sendTextError: new Error('send failed') });
    const webFeatures = new RecordingTransport('web@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'silent'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      }
    ]);

    await expect(transport.sendText('chat@g.us', 'hello')).rejects.toThrow('send failed');
    expect(webFeatures.calls).toEqual([]);
  });

  it('does not report Web as a hybrid fallback when whatsmeow is unavailable', async () => {
    const primary = new RecordingTransport('primary@mock', {
      statusProviderId: 'whatsmeow',
      transportReady: false,
      transportConnected: true,
      transportState: 'starting',
      transportMessage: 'not paired'
    });
    const webFeatures = new RecordingTransport('web@mock', {
      statusProviderId: 'web',
      transportReady: true,
      transportConnected: true,
      transportState: 'ready'
    });
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'silent'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'setGroupMemberTag']),
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    const status = await transport.getTransportStatus?.();

    expect(status?.activeProviderId).toBeUndefined();
    expect(status?.fallbackReason).toBeUndefined();
    expect(status).toMatchObject({
      mode: 'hybrid',
      fallbackActive: false,
      components: [
        { providerId: 'whatsmeow', role: 'primary', ready: false, connected: true },
        { providerId: 'web', role: 'feature', ready: false, connected: false, state: 'idle' }
      ]
    });
    expect(status).not.toHaveProperty('groupControlGovernor');
  });

  it('bounds a provider status read that never settles', async () => {
    vi.useFakeTimers();
    const primary = new RecordingTransport('primary@mock');
    vi.spyOn(primary, 'getTransportStatus').mockImplementation(async () => new Promise<never>(() => undefined));
    const transport = createTransportRouter([{
      id: 'whatsmeow',
      adapter: primary,
      capabilities: transportCapabilitySet(['start', 'stop']),
      eventMode: 'full'
    }], { mode: 'hybrid', primaryProviderId: 'whatsmeow' });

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

  it('reports Web as a feature provider when hybrid uses whatsmeow-owned events', async () => {
    const primary = new RecordingTransport('primary@mock', {
      statusProviderId: 'whatsmeow',
      transportReady: true,
      transportConnected: true,
      transportState: 'ready'
    });
    const webFeatures = new RecordingTransport('web@mock', {
      statusProviderId: 'web',
      transportReady: true,
      transportConnected: true,
      transportState: 'ready'
    });
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'setGroupMemberTag']),
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });
    const onReady = vi.fn();

    await transport.start({ onReady });
    const status = await transport.getTransportStatus?.();

    expect(onReady).toHaveBeenCalledWith('primary@mock', { providerId: 'whatsmeow' });
    expect(webFeatures.calls).toEqual([]);
    expect(status).toMatchObject({
      mode: 'hybrid',
      activeProviderId: 'whatsmeow',
      fallbackActive: false,
      components: [
        { providerId: 'whatsmeow', role: 'primary', ready: true, connected: true, features: ['sendText'], effectiveFeatures: ['sendText'] },
        { providerId: 'web', role: 'feature', ready: false, connected: false, state: 'idle', features: ['setGroupMemberTag'], effectiveFeatures: ['setGroupMemberTag'] }
      ]
    });

    await transport.setGroupMemberTag('chat@g.us', 'speaker');
    const startedStatus = await transport.getTransportStatus?.();

    expect(webFeatures.calls).toEqual(['start', 'setGroupMemberTag:chat@g.us:speaker']);
    expect(startedStatus).toMatchObject({
      mode: 'hybrid',
      activeProviderId: 'whatsmeow',
      fallbackActive: false,
      components: [
        { providerId: 'whatsmeow', role: 'primary', ready: true, connected: true, features: ['sendText'], effectiveFeatures: ['sendText'] },
        { providerId: 'web', role: 'feature', ready: true, connected: true, features: ['setGroupMemberTag'], effectiveFeatures: ['setGroupMemberTag'] }
      ]
    });
  });

  it('keeps a ready primary online when an eager feature provider cannot start', async () => {
    const primary = new RecordingTransport('primary@mock', {
      statusProviderId: 'whatsmeow',
      transportReady: true,
      transportConnected: true,
      transportState: 'ready'
    });
    const baileysFeatures = new RecordingTransport('baileys@mock', {
      startError: new Error('Baileys client is temporarily outdated')
    });
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      },
      {
        id: 'baileys',
        adapter: baileysFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'createCommunitySubgroupCandidate']),
        eventMode: 'silent',
        eagerStart: true
      }
    ], { mode: 'hybrid' });
    const onReady = vi.fn();

    await expect(transport.start({ onReady })).resolves.toBeUndefined();
    const status = await transport.getTransportStatus?.();

    expect(onReady).toHaveBeenCalledTimes(1);
    expect(onReady).toHaveBeenCalledWith('primary@mock', { providerId: 'whatsmeow' });
    expect(primary.calls).toEqual(['start']);
    expect(baileysFeatures.calls).toEqual(['start']);
    expect(status).toMatchObject({
      mode: 'hybrid',
      activeProviderId: 'whatsmeow',
      components: [
        { providerId: 'whatsmeow', role: 'primary', ready: true },
        {
          providerId: 'baileys',
          role: 'feature',
          ready: false,
          connected: false,
          state: 'unavailable',
          message: 'Baileys client is temporarily outdated'
        }
      ]
    });
  });

  it('uses the configured socket provider as primary and starts all others lazily', async () => {
    const whatsmeowFeatures = new RecordingTransport('whatsmeow@mock', {
      statusProviderId: 'whatsmeow',
      transportReady: true,
      transportConnected: true,
      transportState: 'ready'
    });
    const baileysPrimary = new RecordingTransport('baileys@mock', {
      statusProviderId: 'baileys',
      transportReady: true,
      transportConnected: true,
      transportState: 'ready'
    });
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: whatsmeowFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'setGroupMemberTag']),
        eventMode: 'silent'
      },
      {
        id: 'baileys',
        adapter: baileysPrimary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      }
    ], { mode: 'hybrid', primaryProviderId: 'baileys' });

    await transport.start({});
    await transport.sendText('chat@g.us', 'hello');
    await transport.setGroupMemberTag('chat@g.us', 'speaker');
    const status = await transport.getTransportStatus?.();

    expect(baileysPrimary.calls).toEqual(['start', 'sendText:chat@g.us:hello']);
    expect(whatsmeowFeatures.calls).toEqual(['start', 'setGroupMemberTag:chat@g.us:speaker']);
    expect(status).toMatchObject({
      mode: 'hybrid',
      activeProviderId: 'baileys',
      components: [
        { providerId: 'baileys', role: 'primary', ready: true },
        { providerId: 'whatsmeow', role: 'feature', ready: true }
      ]
    });
  });

  it('switches the primary socket provider at runtime', async () => {
    const whatsmeowPrimary = new RecordingTransport('whatsmeow@mock', {
      statusProviderId: 'whatsmeow',
      transportReady: true,
      transportConnected: true,
      transportState: 'ready'
    });
    const baileysPrimary = new RecordingTransport('baileys@mock', {
      statusProviderId: 'baileys',
      transportReady: true,
      transportConnected: true,
      transportState: 'ready'
    });
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: whatsmeowPrimary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText'])
      },
      {
        id: 'baileys',
        adapter: baileysPrimary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText'])
      }
    ], { mode: 'hybrid', primaryProviderId: 'whatsmeow' });
    const onReady = vi.fn();

    await transport.start({ onReady });
    await transport.setPrimaryProviderId?.('baileys');
    await transport.sendText('chat@g.us', 'hello from baileys');
    const status = await transport.getTransportStatus?.();

    expect(transport.getPrimaryProviderId?.()).toBe('baileys');
    expect(onReady).toHaveBeenCalledWith('whatsmeow@mock', { providerId: 'whatsmeow' });
    expect(onReady).toHaveBeenCalledWith('baileys@mock', { providerId: 'baileys' });
    expect(whatsmeowPrimary.calls).toEqual(['start', 'stop']);
    expect(baileysPrimary.calls).toEqual(['start', 'sendText:chat@g.us:hello from baileys']);
    expect(status).toMatchObject({
      mode: 'hybrid',
      activeProviderId: 'baileys',
      components: [
        { providerId: 'baileys', role: 'primary', ready: true },
        { providerId: 'whatsmeow', role: 'feature', ready: false, state: 'idle' }
      ]
    });
  });

  it('accepts a future socket provider binding as primary', async () => {
    const futurePrimary = new RecordingTransport('future@mock', {
      statusProviderId: 'wppconnect',
      transportReady: true,
      transportConnected: true,
      transportState: 'ready'
    });
    const secondarySocket = new RecordingTransport('secondary@mock', {
      statusProviderId: 'whatsapp-rust',
      transportReady: true,
      transportConnected: true,
      transportState: 'ready'
    });
    const webFeatures = new RecordingTransport('web@mock', {
      statusProviderId: 'web',
      transportReady: true,
      transportConnected: true,
      transportState: 'ready'
    });
    const transport = createTransportRouter([
      {
        id: 'wppconnect',
        adapter: futurePrimary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText'])
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'setGroupMemberTag']),
        kind: 'web',
        primaryEligible: false,
        eventMode: 'silent'
      },
      {
        id: 'whatsapp-rust',
        adapter: secondarySocket,
        capabilities: transportCapabilitySet(['start', 'stop', 'setGroupMemberTag']),
        kind: 'socket',
        eventMode: 'silent'
      }
    ], { mode: 'hybrid', primaryProviderId: 'wppconnect' });

    await transport.start({});
    await transport.sendText('chat@g.us', 'hello');
    await transport.setGroupMemberTag('chat@g.us', 'speaker');
    const status = await transport.getTransportStatus?.();

    expect(futurePrimary.calls).toEqual(['start', 'sendText:chat@g.us:hello']);
    expect(secondarySocket.calls).toEqual(['start', 'setGroupMemberTag:chat@g.us:speaker']);
    expect(webFeatures.calls).toEqual([]);
    expect(status).toMatchObject({
      mode: 'hybrid',
      activeProviderId: 'wppconnect',
      components: [
        { providerId: 'wppconnect', role: 'primary', ready: true },
        { providerId: 'whatsapp-rust', role: 'feature', ready: true, effectiveFeatures: ['setGroupMemberTag'] },
        { providerId: 'web', role: 'feature', ready: false, state: 'idle', effectiveFeatures: [] }
      ]
    });
  });

  it('rejects non-primary-eligible providers as primary', () => {
    expect(() => createTransportRouter([
      {
        id: 'web',
        adapter: new RecordingTransport('web@mock'),
        capabilities: transportCapabilitySet(['start', 'stop']),
        primaryEligible: false
      }
    ], { mode: 'hybrid', primaryProviderId: 'web' })).toThrow('Primary transport provider web is not primary-eligible.');
  });

  it('stops a lazy Web feature provider after the configured idle timeout and restarts it on demand', async () => {
    vi.useFakeTimers();
    const primary = new RecordingTransport('primary@mock', {
      statusProviderId: 'whatsmeow',
      transportReady: true,
      transportConnected: true,
      transportState: 'ready'
    });
    const webFeatures = new RecordingTransport('web@mock', {
      statusProviderId: 'web',
      transportReady: true,
      transportConnected: true,
      transportState: 'ready'
    });
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'setGroupMemberTag']),
        eventMode: 'silent'
      }
    ], { mode: 'hybrid', lazyProviderIdleTimeoutMs: 1000 });

    try {
      await transport.start({});
      await transport.setGroupMemberTag('chat@g.us', 'speaker');
      expect(webFeatures.calls).toEqual(['start', 'setGroupMemberTag:chat@g.us:speaker']);

      await vi.advanceTimersByTimeAsync(999);
      expect(webFeatures.calls).toEqual(['start', 'setGroupMemberTag:chat@g.us:speaker']);

      await vi.advanceTimersByTimeAsync(1);
      expect(webFeatures.calls).toEqual(['start', 'setGroupMemberTag:chat@g.us:speaker', 'stop']);
      await expect(transport.getTransportStatus?.()).resolves.toMatchObject({
        components: [
          { providerId: 'whatsmeow', ready: true, connected: true },
          { providerId: 'web', ready: false, connected: false, state: 'idle' }
        ]
      });

      await transport.setGroupMemberTag('chat@g.us', 'speaker-again');
      expect(webFeatures.calls).toEqual([
        'start',
        'setGroupMemberTag:chat@g.us:speaker',
        'stop',
        'start',
        'setGroupMemberTag:chat@g.us:speaker-again'
      ]);
    } finally {
      await transport.stop();
      vi.useRealTimers();
    }
  });

  it('reschedules lazy Web feature provider idle teardown after repeated use', async () => {
    vi.useFakeTimers();
    const primary = new RecordingTransport('primary@mock');
    const webFeatures = new RecordingTransport('web@mock');
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'setGroupMemberTag']),
        eventMode: 'silent'
      }
    ], { mode: 'hybrid', lazyProviderIdleTimeoutMs: 1000 });

    try {
      await transport.start({});
      await transport.setGroupMemberTag('chat@g.us', 'first');
      await vi.advanceTimersByTimeAsync(750);
      await transport.setGroupMemberTag('chat@g.us', 'second');
      await vi.advanceTimersByTimeAsync(999);
      expect(webFeatures.calls).toEqual([
        'start',
        'setGroupMemberTag:chat@g.us:first',
        'setGroupMemberTag:chat@g.us:second'
      ]);

      await vi.advanceTimersByTimeAsync(1);
      expect(webFeatures.calls).toEqual([
        'start',
        'setGroupMemberTag:chat@g.us:first',
        'setGroupMemberTag:chat@g.us:second',
        'stop'
      ]);
    } finally {
      await transport.stop();
      vi.useRealTimers();
    }
  });

  it('protects active lazy Web calls and retries a failed idle stop', async () => {
    vi.useFakeTimers();
    const primary = new RecordingTransport('primary@mock');
    const web = new RecordingTransport('web@mock');
    const stop = vi.spyOn(web, 'stop').mockRejectedValueOnce(new Error('destroy failed'));
    let finish: (available: boolean) => void = () => undefined;
    const active = new Promise<boolean>((resolve) => { finish = resolve; });
    const check = vi.spyOn(web, 'canSendGroupHistoryBundle').mockReturnValue(active);
    const transport = createTransportRouter([
      { id: 'whatsmeow', adapter: primary, capabilities: transportCapabilitySet(['start', 'stop']) },
      { id: 'web', adapter: web, eventMode: 'silent', capabilities: transportCapabilitySet([
        'start', 'stop', 'canSendGroupHistoryBundle'
      ]) }
    ], { mode: 'hybrid', lazyProviderIdleTimeoutMs: 1000 });

    try {
      await transport.start({});
      const pending = transport.canSendGroupHistoryBundle('group@g.us');
      await vi.advanceTimersByTimeAsync(2000);
      expect(check).toHaveBeenCalledTimes(1);
      expect(stop).not.toHaveBeenCalled();
      finish(true);
      await pending;
      await vi.advanceTimersByTimeAsync(1000);
      expect(stop).toHaveBeenCalledTimes(1);
      await vi.advanceTimersByTimeAsync(1000);
      expect(stop).toHaveBeenCalledTimes(2);
      await expect(transport.canSendGroupHistoryBundle('group@g.us')).resolves.toBe(true);
      expect(web.calls).toEqual(['start', 'stop', 'start']);
    } finally {
      await transport.stop();
      vi.useRealTimers();
    }
  });

  it.each([
    { idleTimeout: 0, eventMode: 'silent' as const },
    { idleTimeout: 1000, eventMode: 'full' as const }
  ])('keeps Web running with idle timeout $idleTimeout and event mode $eventMode', async ({ idleTimeout, eventMode }) => {
    vi.useFakeTimers();
    const primary = new RecordingTransport('primary@mock');
    const web = new RecordingTransport('web@mock');
    const transport = createTransportRouter([
      { id: 'whatsmeow', adapter: primary, capabilities: transportCapabilitySet(['start', 'stop']) },
      { id: 'web', adapter: web, eventMode, capabilities: transportCapabilitySet([
        'start', 'stop', 'setGroupMemberTag'
      ]) }
    ], { mode: 'hybrid', lazyProviderIdleTimeoutMs: idleTimeout });

    try {
      await transport.start({});
      await transport.setGroupMemberTag('chat@g.us', 'speaker');
      await vi.advanceTimersByTimeAsync(10_000);
      expect(web.calls).toEqual(['start', 'setGroupMemberTag:chat@g.us:speaker']);
    } finally {
      await transport.stop();
      vi.useRealTimers();
    }
  });

  it('does not promote a Web feature provider when the whatsmeow event owner is not ready', async () => {
    const primary = new RecordingTransport('primary@mock', {
      statusProviderId: 'whatsmeow',
      transportReady: false,
      transportConnected: true,
      transportState: 'starting',
      transportMessage: 'not paired'
    });
    const webFeatures = new RecordingTransport('web@mock', {
      statusProviderId: 'web',
      transportReady: true,
      transportConnected: true,
      transportState: 'ready'
    });
    const transport = createTransportRouter([
      {
        id: 'whatsmeow',
        adapter: primary,
        capabilities: transportCapabilitySet(['start', 'stop', 'sendText']),
        eventMode: 'full'
      },
      {
        id: 'web',
        adapter: webFeatures,
        capabilities: transportCapabilitySet(['start', 'stop', 'setGroupMemberTag']),
        eventMode: 'silent'
      }
    ], { mode: 'hybrid' });

    const status = await transport.getTransportStatus?.();

    expect(status?.activeProviderId).toBeUndefined();
    expect(status?.fallbackReason).toBeUndefined();
    expect(status).toMatchObject({
      mode: 'hybrid',
      fallbackActive: false,
      components: [
        { providerId: 'whatsmeow', role: 'primary', ready: false, connected: true },
        { providerId: 'web', role: 'feature', ready: false, connected: false, state: 'idle' }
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

function message(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    id: 'msg',
    chatId: 'group@g.us',
    authorWid: 'alice@mock',
    senderWid: 'alice@mock',
    fromMe: false,
    timestamp: new Date('2026-06-12T09:00:00.000Z'),
    type: 'chat',
    body: 'hello',
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'group',
    ...overrides
  };
}

class UnacknowledgedPairingTransport extends RecordingTransport {
  override async requestPairingCode(phoneNumber?: string): Promise<any> {
    this.calls.push(`requestPairingCode:${phoneNumber ?? ''}`);
    return 'PAIR1234';
  }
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
