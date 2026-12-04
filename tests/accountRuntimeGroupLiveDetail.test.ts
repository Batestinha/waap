import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  OPTIONAL_LIVE_DETAIL_TIMEOUT_MS,
  REQUIRED_LIVE_DETAIL_TIMEOUT_MS,
  groupLiveDetail
} from '../src/runtime/accountRuntime/groupLiveDetail';
import type {
  GroupCapabilities,
  GroupControlReadOptions,
  GroupMetadataSnapshot,
  TransportAdapter,
  TransportPrivateProbeHealthReport
} from '../src/platform/transport/transportTypes';
import { IdentityAddressTestDouble } from './identityAddressTestDouble';

const CHAT_ID = '120363427548927966@g.us';
const BOT_WID = '351999000101@c.us';

describe('account runtime group live detail', () => {
  afterEach(() => {
    vi.useRealTimers();
  });

  it('finishes required evidence before starting optional enrichment', async () => {
    let releaseMetadata!: () => void;
    const metadataGate = new Promise<void>((resolve) => {
      releaseMetadata = resolve;
    });
    const getGroupCapabilities = vi.fn(async () => capabilities());
    const getKnownContacts = vi.fn(async () => []);
    const getPrivateProbeStatuses = vi.fn(async () => privateProbeReport());
    const canSendGroupHistoryBundle = vi.fn(async () => true);
    const detailPromise = groupLiveDetail({
      chatId: CHAT_ID,
      getCachedStatus: async () => null,
      transport: transport({
        getGroupMetadataSnapshot: async () => {
          await metadataGate;
          return metadata();
        },
        getGroupCapabilities,
        getKnownContacts,
        getPrivateProbeStatuses,
        canSendGroupHistoryBundle
      }),
      identities: identities()
    });

    await Promise.resolve();
    await Promise.resolve();
    expect(getGroupCapabilities).not.toHaveBeenCalled();
    expect(getKnownContacts).not.toHaveBeenCalled();
    expect(getPrivateProbeStatuses).not.toHaveBeenCalled();
    expect(canSendGroupHistoryBundle).not.toHaveBeenCalled();

    releaseMetadata();
    const detail = await detailPromise;

    expect(getGroupCapabilities).not.toHaveBeenCalled();
    expect(getKnownContacts).toHaveBeenCalled();
    expect(getPrivateProbeStatuses).toHaveBeenCalled();
    expect(canSendGroupHistoryBundle).toHaveBeenCalledWith(CHAT_ID);
    expect(detail.capabilities).toMatchObject({
      botIsMember: true,
      botIsAdmin: true,
      canSend: true,
      canRemoveMembers: true
    });
    expect(detail.liveWarnings).not.toEqual(expect.arrayContaining([
      expect.stringContaining('capabilities:')
    ]));
    expect(detail.liveError).toBeUndefined();
  });

  it('reads the parent role through Whatsmeow capabilities before optional enrichment', async () => {
    vi.useFakeTimers();
    const parentId = '120363427548927967@g.us';
    const getGroupCapabilities = vi.fn(async (_chatId: string, _options?: GroupControlReadOptions) => {
      await new Promise(resolve => setTimeout(resolve, 2_500));
      return capabilities();
    });
    const adapter = transport({ getGroupMetadataSnapshot: async () => metadata({ linkedParent: parentId }), getGroupCapabilities });
    const participants = vi.spyOn(adapter, 'getGroupParticipants');
    const identityAuthority = identities();
    const resolveIdentity = vi.spyOn(identityAuthority, 'resolveStableIdentity');
    const request = groupLiveDetail({ chatId: CHAT_ID, getCachedStatus: async () => null, transport: adapter, identities: identityAuthority });

    await vi.advanceTimersByTimeAsync(2_500);
    const detail = await request;

    expect(getGroupCapabilities).toHaveBeenCalledExactlyOnceWith(parentId, expect.objectContaining({
      requiredProviderId: 'whatsmeow', governorPriority: 'interactive', signal: expect.any(AbortSignal)
    }));
    expect(participants.mock.calls.map(([chatId]) => chatId)).toEqual([CHAT_ID]);
    expect(resolveIdentity.mock.calls.every(([wid]) => wid === BOT_WID)).toBe(true);
    expect(detail.nativeControls?.role).toMatchObject({
      botCommunityRole: 'admin', evidence: expect.arrayContaining(['live-parent-capabilities'])
    });
    expect(detail.liveWarnings).toBeUndefined();
  });

  it('bounds a stalled parent read and leaves subgroup details and actions available', async () => {
    vi.useFakeTimers();
    const parentId = '120363427548927967@g.us';
    const getGroupCapabilities = vi.fn((_chatId: string, _options?: GroupControlReadOptions) =>
      new Promise<GroupCapabilities>(() => undefined));
    const request = groupLiveDetail({ chatId: CHAT_ID, getCachedStatus: async () => null,
      transport: transport({ getGroupMetadataSnapshot: async () => metadata({ linkedParent: parentId }), getGroupCapabilities }),
      identities: identities()
    });

    await vi.advanceTimersByTimeAsync(REQUIRED_LIVE_DETAIL_TIMEOUT_MS);
    const detail = await request;
    expect(getGroupCapabilities.mock.calls[0]?.[1]?.signal?.aborted).toBe(true);
    expect(detail.liveError).toBeUndefined();
    expect(detail.participants).toHaveLength(1);
    expect(detail.nativeControls?.role.botGroupRole).toBe('admin');
    const unlink = detail.nativeControls?.controls.find(control => control.descriptor.id === 'community.groups.unlink');
    expect(unlink?.availability).toMatchObject({
      enabled: false, reason: 'Live parent community role is unavailable.'
    });
    expect(detail.liveWarnings).toContain('parent community role: live detail evidence timed out after 8000ms');
  });

  it('resolves optional contacts through one passive persisted-identity batch', async () => {
    const contactWid = '351900000099@c.us';
    const identityAuthority = identities();
    identityAuthority.set(contactWid, [contactWid], contactWid, undefined, 'identity:contact');
    const resolveStableIdentity = vi.spyOn(identityAuthority, 'resolveStableIdentity');
    const resolvePersistedStableIdentities = vi.spyOn(
      identityAuthority,
      'resolvePersistedStableIdentities'
    );

    const detail = await groupLiveDetail({
      chatId: CHAT_ID,
      getCachedStatus: async () => null,
      transport: transport({
        getKnownContacts: async () => [{ wid: contactWid, displayName: 'Known contact' }]
      }),
      identities: identityAuthority
    });

    expect(resolvePersistedStableIdentities).toHaveBeenCalledOnce();
    expect(resolvePersistedStableIdentities).toHaveBeenCalledWith([contactWid], 'web');
    expect(resolveStableIdentity).not.toHaveBeenCalledWith(contactWid);
    expect(detail.contacts).toEqual([{
      wid: contactWid,
      identityId: 'identity:contact',
      displayName: 'Known contact'
    }]);
    expect(detail.liveWarnings).toBeUndefined();
  });

  it('cancels provider-pinned interactive role reads at the shared evidence deadline', async () => {
    vi.useFakeTimers();
    let metadataSignal: AbortSignal | undefined;
    let participantSignal: AbortSignal | undefined;
    const pendingRead = (
      options: GroupControlReadOptions | undefined,
      capture: (signal: AbortSignal) => void
    ) => new Promise<never>((_resolve, reject) => {
      const signal = options?.signal;
      if (!signal) {
        reject(new Error('missing group-read deadline'));
        return;
      }
      capture(signal);
      signal.addEventListener('abort', () => reject(signal.reason), { once: true });
    });
    const getGroupMetadataSnapshot = vi.fn((
      _chatId: string,
      options?: GroupControlReadOptions
    ) => pendingRead(options, (signal) => {
      metadataSignal = signal;
    }));
    const getGroupParticipants = vi.fn((
      _chatId: string,
      options?: GroupControlReadOptions
    ) => pendingRead(options, (signal) => {
      participantSignal = signal;
    }));
    const detailPromise = groupLiveDetail({
      chatId: CHAT_ID,
      getCachedStatus: async () => null,
      transport: transport({
        getGroupMetadataSnapshot,
        getGroupParticipants
      }),
      identities: identities()
    });

    await vi.advanceTimersByTimeAsync(REQUIRED_LIVE_DETAIL_TIMEOUT_MS);
    const detail = await detailPromise;

    expect(metadataSignal?.aborted).toBe(true);
    expect(participantSignal?.aborted).toBe(true);
    expect(getGroupMetadataSnapshot).toHaveBeenCalledWith(CHAT_ID, expect.objectContaining({
      requiredProviderId: 'whatsmeow',
      governorPriority: 'interactive'
    }));
    expect(getGroupParticipants).toHaveBeenCalledWith(CHAT_ID, expect.objectContaining({
      requiredProviderId: 'whatsmeow',
      governorPriority: 'interactive'
    }));
    expect(detail.liveError).toContain('live detail evidence timed out after 8000ms');
  });

  it.each([
    {
      name: 'group',
      metadata: metadata(),
      isSuperAdmin: false,
      controlId: 'group.dismantle'
    },
    {
      name: 'community child group',
      metadata: metadata({ linkedParent: '120363400000000000@g.us' }),
      isSuperAdmin: false,
      controlId: 'group.dismantle'
    },
    {
      name: 'community',
      metadata: metadata({ isCommunity: true }),
      isSuperAdmin: true,
      controlId: 'community.dismantle'
    }
  ])('keeps the $name dismantle control usable when optional Web evidence hangs', async ({
    metadata: liveMetadata,
    isSuperAdmin,
    controlId
  }) => {
    vi.useFakeTimers();
    const never = new Promise<never>(() => undefined);
    const detailPromise = groupLiveDetail({
      chatId: CHAT_ID,
      getCachedStatus: async () => null,
      transport: transport({
        getGroupMetadataSnapshot: async () => liveMetadata,
        getGroupParticipants: async () => [{
          wid: BOT_WID,
          isAdmin: true,
          isSuperAdmin
        }],
        getKnownContacts: async () => never,
        getPrivateProbeStatuses: async () => never,
        canSendGroupHistoryBundle: async () => never
      }),
      identities: identities()
    });
    let settled = false;
    void detailPromise.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(OPTIONAL_LIVE_DETAIL_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const detail = await detailPromise;

    expect(detail.liveError).toBeUndefined();
    expect(detail.liveWarnings).toEqual(expect.arrayContaining([
      expect.stringContaining('contacts:'),
      expect.stringContaining('private probes:')
    ]));
    expect(detail.liveWarnings).not.toEqual(expect.arrayContaining([
      expect.stringContaining('group history sender gate:')
    ]));
    expect(controlState(detail, controlId)?.availability).toMatchObject({
      visible: true,
      enabled: true
    });
    if (controlId === 'group.dismantle') {
      expect(controlState(detail, 'group.messageHistoryOnAdd')?.availability).toMatchObject({
        enabled: false,
        reason: 'WhatsApp group-history sender availability is unavailable for this chat.'
      });
    }
  });

  it('fails closed without inferring an ordinary group when authoritative metadata is missing', async () => {
    const detail = await groupLiveDetail({
      chatId: CHAT_ID,
      getCachedStatus: async () => null,
      transport: transport({
        getGroupMetadataSnapshot: async () => metadata({ source: 'not-found' })
      }),
      identities: identities()
    });

    expect(detail.nativeControls).toBeUndefined();
    expect(detail.liveError).toContain(`metadata: WhatsApp did not return authoritative metadata for ${CHAT_ID}.`);
  });

  it('fails closed when authoritative participant role evidence is unavailable', async () => {
    const detail = await groupLiveDetail({
      chatId: CHAT_ID,
      getCachedStatus: async () => null,
      transport: transport({
        getGroupParticipants: async () => {
          throw new Error('participant evidence unavailable');
        }
      }),
      identities: identities()
    });

    expect(detail.nativeControls).toBeUndefined();
    expect(detail.liveError).toContain('participants: participant evidence unavailable');
  });

  it('fails closed when stable bot or participant identity resolution fails', async () => {
    const detail = await groupLiveDetail({
      chatId: CHAT_ID,
      getCachedStatus: async () => null,
      transport: transport(),
      identities: {
        resolveStableIdentity: async () => {
          throw new Error('stable identity store unavailable');
        }
      }
    });

    expect(detail.nativeControls).toBeUndefined();
    expect(detail.liveError).toContain('stable identity: bot');
    expect(detail.liveError).toContain('stable identity store unavailable');
  });

  it('bounds required stable-identity evidence within the shared eight-second deadline', async () => {
    vi.useFakeTimers();
    const detailPromise = groupLiveDetail({
      chatId: CHAT_ID,
      getCachedStatus: async () => null,
      transport: transport(),
      identities: {
        resolveStableIdentity: async () => new Promise<never>(() => undefined)
      }
    });
    let settled = false;
    void detailPromise.then(() => {
      settled = true;
    });

    await vi.advanceTimersByTimeAsync(REQUIRED_LIVE_DETAIL_TIMEOUT_MS - 1);
    expect(settled).toBe(false);
    await vi.advanceTimersByTimeAsync(1);
    const detail = await detailPromise;

    expect(detail.nativeControls).toBeUndefined();
    expect(detail.liveError).toContain('stable identity: live detail evidence timed out after 8000ms');
  });
});

function transport(overrides: Partial<TransportAdapter> = {}): TransportAdapter {
  return {
    getGroupMetadataSnapshot: async () => metadata(),
    getGroupParticipants: async () => [{
      wid: BOT_WID,
      isAdmin: true,
      isSuperAdmin: false
    }],
    getGroupCapabilities: async () => capabilities(),
    getKnownContacts: async () => [],
    getCurrentBotWid: async () => BOT_WID,
    getPrivateProbeStatuses: async () => privateProbeReport(),
    canSendGroupHistoryBundle: async () => true,
    ...overrides
  } as TransportAdapter;
}

function identities(): IdentityAddressTestDouble {
  return new IdentityAddressTestDouble([{
    wid: BOT_WID,
    identityId: 'identity:bot'
  }]);
}

function metadata(overrides: Partial<GroupMetadataSnapshot> = {}): GroupMetadataSnapshot {
  return {
    chatId: CHAT_ID,
    metadataKeys: [],
    source: 'whatsmeow.GetGroupInfo',
    ...overrides
  };
}

function capabilities(): GroupCapabilities {
  return {
    botIsMember: true,
    botIsAdmin: true,
    botIsSuperAdmin: false,
    canSend: true,
    canChangeInfo: true,
    canAddMembers: true,
    canRemoveMembers: true,
    canPromoteDemote: true,
    canDeleteMessages: true,
    canApproveMembers: true,
    canManageInvite: true,
    canSetSubject: true,
    canSetDescription: true
  };
}

function privateProbeReport(): TransportPrivateProbeHealthReport {
  return {
    generatedAt: '2026-09-01T00:00:00.000Z',
    sessionReadyState: 'ready',
    probes: ['group.historyBundle.check'].map((id) => ({
      id,
      risk: id.endsWith('.send') ? 'mutation' : 'read-only',
      modules: ['mock'],
      fallback: 'unsupported',
      status: 'available',
      lastCheckedAt: '2026-09-01T00:00:00.000Z'
    }))
  };
}

function controlState(detail: Awaited<ReturnType<typeof groupLiveDetail>>, controlId: string) {
  return detail.nativeControls?.controls.find((control) => control.descriptor.id === controlId);
}
