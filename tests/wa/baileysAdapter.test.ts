import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { buildGroupParticipantIdentityEvidence } from '../../src/platform/identity/groupParticipantIdentityEvidence';
import { IdentityAddressTestDouble } from '../identityAddressTestDouble';
import { BaileysAdapter as ProductionBaileysAdapter } from '../../src/platform/transport/baileysAdapter';
import {
  TransportCommunityLinkError,
  TransportCommunitySubgroupCandidateCreationError,
  TransportCommunitySubgroupPreCreateError,
  TransportProviderUnavailableError,
  TransportRateLimitError
} from '../../src/platform/transport/transportErrors';
import { OUTBOUND_DOCUMENT_MAX_BYTES } from '../../src/platform/transport/transportFileLoader';
import { NativeGroupMutationPacer } from '../../src/platform/transport/nativeGroupMutationPacer';
import { consumeTransportRateLimitObservation } from '../../src/platform/transport/transportRateLimitObservation';

const identityAddresses = new IdentityAddressTestDouble([{
  wid: '351111111111@c.us',
  aliases: [
    '351111111111@c.us',
    '351111111111@s.whatsapp.net',
    '219606660714619@lid'
  ],
  deliveryChatId: '219606660714619@lid',
  identityId: 'identity:connected-bot'
}]);

class BaileysAdapter extends ProductionBaileysAdapter {
  constructor(...args: ConstructorParameters<typeof ProductionBaileysAdapter>) {
    super(args[0], { ...args[1], identityAddresses });
  }
}

function participantEvidence(
  identityId = 'creator-id',
  phoneWid = '351900000001@s.whatsapp.net',
  lidWid?: string
) {
  return buildGroupParticipantIdentityEvidence({
    identityId,
    canonicalWid: phoneWid.replace('@s.whatsapp.net', '@c.us'),
    providerTargets: {
      baileys: phoneWid,
      whatsmeow: lidWid ?? phoneWid
    },
    correlationWids: [phoneWid, lidWid].filter((wid): wid is string => wid !== undefined)
  });
}

describe('BaileysAdapter', () => {
  it.each([
    ['lid', '219606660714619@lid'],
    ['pn', '351111111111@s.whatsapp.net']
  ])('includes the %s group sender in an event send receipt', async (addressingMode, expectedSender) => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-event-receipt-'));
    const module = fakeBaileysModule([], {
      connectionUpdates: [{ connection: 'open' }],
      socketUser: { id: '351111111111:1@s.whatsapp.net', lid: '219606660714619:1@lid' },
      groupMetadata: { id: 'fixture@g.us', addressingMode, participants: [] }
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, { authPath, importBaileys: async () => module });
    try {
      const onReady = vi.fn();
      await adapter.start({ onReady });
      await waitUntil(() => onReady.mock.calls.length > 0);
      const socket = module.makeWASocket.mock.results[0]!.value as Record<string, unknown>;
      socket.sendMessage = vi.fn(async () => ({ key: { fromMe: true, remoteJid: 'fixture@g.us', id: 'EVENT' } }));
      const result = await adapter.sendScheduledEvent('fixture@g.us', { title: 'Fixture event', startsAt: new Date('2026-11-17T12:00:00Z'), timezone: 'UTC' });
      expect(result?.messageId).toBe(`true_fixture@g.us_EVENT_${expectedSender}`);
    } finally {
      await adapter.stop();
      rmSync(authPath, { recursive: true, force: true });
    }
  });

  it('fails closed for historical poll vote readback', async () => {
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      importBaileys: vi.fn()
    });

    await expect(adapter.getPollVotes('poll-1', {
      asOf: new Date('2026-08-01T12:00:00.000Z')
    })).resolves.toEqual({
      pollWaMsgId: 'poll-1',
      coverage: 'incomplete',
      source: 'baileys',
      votes: [],
      reason: 'historical_poll_readback_unsupported'
    });
  });

  it('rejects oversized documents before requiring a socket or sending', async () => {
    const importBaileys = vi.fn(async () => fakeBaileysModule([]));
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, { importBaileys });

    await expect(adapter.sendDocument('group@g.us', {
      filename: 'oversized.pdf',
      mimeType: 'application/pdf',
      buffer: { length: OUTBOUND_DOCUMENT_MAX_BYTES + 1 } as unknown as Buffer
    })).rejects.toMatchObject({
      certainty: 'not_sent',
      code: 'file_too_large',
      sizeBytes: OUTBOUND_DOCUMENT_MAX_BYTES + 1,
      maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES
    });

    expect(importBaileys).not.toHaveBeenCalled();
  });

  it('rejects non-PN group participants before requiring a socket', async () => {
    const importBaileys = vi.fn(async () => fakeBaileysModule([]));
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, { importBaileys });

    await expect(adapter.createGroup('Launch Crew', ['75570285142027@lid']))
      .rejects.toThrow(
        'Baileys group participant 75570285142027@lid is not an authoritative PN JID.'
      );
    expect(importBaileys).not.toHaveBeenCalled();
  });

  it('rejects non-group JIDs at the community mutation boundary', async () => {
    const importBaileys = vi.fn(async () => fakeBaileysModule([]));
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, { importBaileys });

    await expect(adapter.linkCommunityGroup(
      '351900000001@s.whatsapp.net',
      'community@g.us'
    )).rejects.toThrow('community mutation requires an exact @g.us JID');
    await expect(adapter.linkCommunityGroup(
      'child@g.us',
      '351900000001@s.whatsapp.net'
    )).rejects.toThrow('community mutation requires an exact @g.us JID');

    expect(importBaileys).not.toHaveBeenCalled();
  });

  it('fails closed when the durable mutation ledger contains a non-group JID', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(
      path.join(authPath, 'community-mutation-ledger.json'),
      JSON.stringify({
        version: 1,
        entries: [{
          operation: 'link',
          childGroupJid: '351900000001@s.whatsapp.net',
          parentCommunityJid: 'community@g.us',
          state: 'verify_only',
          mutationEpoch: 1,
          observationCount: 1,
          negativeObservationCount: 1,
          lastMutationOutcome: 'outcome_unknown',
          recordedAt: '2026-08-09T12:00:00.000Z'
        }]
      })
    );
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .rejects.toThrow('community mutation requires an exact @g.us JID');
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
  });

  it('migrates an exhausted legacy atomic fence to a readback-only tombstone', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(
      path.join(authPath, 'community-mutation-ledger.json'),
      JSON.stringify({
        version: 1,
        entries: [{
          operation: 'link',
          childGroupJid: 'child@g.us',
          parentCommunityJid: 'community@g.us',
          state: 'verify_only',
          mutationEpoch: 1,
          observationCount: 0,
          negativeObservationCount: 0,
          lastMutationOutcome: 'not_attempted',
          recordedAt: '2026-08-09T12:00:00.000Z'
        }]
      })
    );
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .rejects.toMatchObject({
        mutationDisposition: 'not_attempted',
        recoveryDisposition: 'verify_only'
      });
    expect(readCommunityMutationLedger(authPath).entries).toEqual([
      expect.objectContaining({
        state: 'verify_only',
        mutationEpoch: 1,
        observationCount: 1,
        negativeObservationCount: 1,
        lastMutationOutcome: 'not_attempted',
        readbackOnly: true
      })
    ]);
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'links'
    )).toHaveLength(0);
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
  });

  it('replaces a resolved unlink ledger with a verify-only link tombstone', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(
      path.join(authPath, 'community-mutation-ledger.json'),
      JSON.stringify({
        version: 1,
        entries: [{
          operation: 'unlink',
          childGroupJid: 'child@g.us',
          parentCommunityJid: 'community@g.us',
          state: 'verify_only',
          mutationEpoch: 1,
          observationCount: 0,
          negativeObservationCount: 0,
          lastMutationOutcome: 'acknowledged',
          recordedAt: '2026-08-09T12:00:00.000Z'
        }]
      })
    );
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    await socket.communityLinkGroup('child@g.us', 'community@g.us');
    socket.communityLinkGroup.mockClear();

    await expect(adapter.linkCommunityGroup(
      'child@g.us',
      'community@g.us',
      [],
      [],
      { mutationPolicy: 'verify_only' }
    )).resolves.toBeUndefined();
    expect(readCommunityMutationLedger(authPath).entries).toEqual([
      expect.objectContaining({
        operation: 'link',
        childGroupJid: 'child@g.us',
        parentCommunityJid: 'community@g.us',
        state: 'verify_only',
        mutationEpoch: 1,
        observationCount: 0,
        negativeObservationCount: 0,
        lastMutationOutcome: 'not_attempted',
        readbackOnly: true
      })
    ]);
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'links'
    )).toHaveLength(0);
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
  });

  it.each([
    ['add', (adapter: BaileysAdapter, participantWid: string) => adapter.addParticipant('group@g.us', participantWid)],
    ['remove', (adapter: BaileysAdapter, participantWid: string) => adapter.removeParticipant('group@g.us', participantWid)],
    ['promote', (adapter: BaileysAdapter, participantWid: string) => adapter.promoteParticipant('group@g.us', participantWid)],
    ['demote', (adapter: BaileysAdapter, participantWid: string) => adapter.demoteParticipant('group@g.us', participantWid)],
    ['approve', (adapter: BaileysAdapter, participantWid: string) => adapter.approveMembershipRequest('group@g.us', participantWid)],
    ['reject', (adapter: BaileysAdapter, participantWid: string) => adapter.rejectMembershipRequest('group@g.us', participantWid)]
  ])('rejects non-PN identities at the %s membership IQ boundary', async (_action, invoke) => {
    const importBaileys = vi.fn(async () => fakeBaileysModule([]));
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, { importBaileys });

    await expect(invoke(adapter, '75570285142027@lid')).rejects.toThrow(
      'Baileys group participant 75570285142027@lid is not an authoritative PN JID.'
    );
    await expect(invoke(adapter, '351999000104@c.us')).rejects.toThrow(
      'Baileys group participant 351999000104@c.us is not an authoritative PN JID.'
    );

    expect(importBaileys).not.toHaveBeenCalled();
  });

  it.each([
    ['addParticipant', (adapter: BaileysAdapter) => adapter.addParticipant('group@g.us', '351900000001@s.whatsapp.net')],
    ['removeParticipant', (adapter: BaileysAdapter) => adapter.removeParticipant('group@g.us', '351900000001@s.whatsapp.net')],
    ['promoteParticipant', (adapter: BaileysAdapter) => adapter.promoteParticipant('group@g.us', '351900000001@s.whatsapp.net')],
    ['demoteParticipant', (adapter: BaileysAdapter) => adapter.demoteParticipant('group@g.us', '351900000001@s.whatsapp.net')],
    ['approveMembershipRequest', (adapter: BaileysAdapter) => adapter.approveMembershipRequest('group@g.us', '351900000001@s.whatsapp.net')],
    ['rejectMembershipRequest', (adapter: BaileysAdapter) => adapter.rejectMembershipRequest('group@g.us', '351900000001@s.whatsapp.net')]
  ] as const)('normalizes every %s result-row 429', async (method, invoke) => {
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [{ connection: 'open' }],
      participantUpdateStatus: '429'
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath: mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-')),
      importBaileys: async () => baileys
    });
    await adapter.start({});

    await expect(invoke(adapter)).rejects.toMatchObject({
      name: 'TransportRateLimitError',
      code: 'rate_overlimit',
      statusCode: 429,
      providerId: 'baileys',
      method,
      source: 'provider',
      outcome: 'rejected'
    } satisfies Partial<TransportRateLimitError>);
  });

  it.each([
    ['addParticipant', (adapter: BaileysAdapter) => adapter.addParticipant('group@g.us', '351900000001@s.whatsapp.net')],
    ['removeParticipant', (adapter: BaileysAdapter) => adapter.removeParticipant('group@g.us', '351900000001@s.whatsapp.net')],
    ['promoteParticipant', (adapter: BaileysAdapter) => adapter.promoteParticipant('group@g.us', '351900000001@s.whatsapp.net')],
    ['demoteParticipant', (adapter: BaileysAdapter) => adapter.demoteParticipant('group@g.us', '351900000001@s.whatsapp.net')],
    ['approveMembershipRequest', (adapter: BaileysAdapter) => adapter.approveMembershipRequest('group@g.us', '351900000001@s.whatsapp.net')],
    ['rejectMembershipRequest', (adapter: BaileysAdapter) => adapter.rejectMembershipRequest('group@g.us', '351900000001@s.whatsapp.net')]
  ] as const)('rejects a missing %s result row instead of assuming success', async (method, invoke) => {
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [{ connection: 'open' }],
      participantUpdateResults: []
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath: mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-')),
      importBaileys: async () => baileys
    });
    await adapter.start({});

    await expect(invoke(adapter)).rejects.toThrow(
      `Baileys returned 0 participant result rows for 1 requested participants in ${method}.`
    );
  });

  it.each([
    ['addParticipant', (adapter: BaileysAdapter) => adapter.addParticipant('group@g.us', '351900000001@s.whatsapp.net')],
    ['removeParticipant', (adapter: BaileysAdapter) => adapter.removeParticipant('group@g.us', '351900000001@s.whatsapp.net')],
    ['promoteParticipant', (adapter: BaileysAdapter) => adapter.promoteParticipant('group@g.us', '351900000001@s.whatsapp.net')],
    ['demoteParticipant', (adapter: BaileysAdapter) => adapter.demoteParticipant('group@g.us', '351900000001@s.whatsapp.net')]
  ] as const)('does not report a rejected %s result row as success', async (method, invoke) => {
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [{ connection: 'open' }],
      participantUpdateStatus: '403'
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath: mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-')),
      importBaileys: async () => baileys
    });
    await adapter.start({});

    await expect(invoke(adapter)).rejects.toThrow(
      `WhatsApp rejected ${method} with status 403.`
    );
  });

  it('normalizes a structured participant IQ 429 thrown before result rows', async () => {
    const providerError = { isBoom: true, data: 429, message: 'opaque provider rejection' };
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [{ connection: 'open' }],
      participantUpdateError: providerError
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath: mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-')),
      importBaileys: async () => baileys
    });
    await adapter.start({});

    await expect(adapter.removeParticipant(
      'group@g.us',
      '351900000001@s.whatsapp.net'
    )).rejects.toBeInstanceOf(TransportRateLimitError);
  });

  it('normalizes a structured create-group 429', async () => {
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [{ connection: 'open' }],
      groupCreateError: { isBoom: true, data: 429, message: 'opaque provider rejection' }
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath: mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-')),
      importBaileys: async () => baileys
    });
    await adapter.start({});

    await expect(adapter.createGroup('Group', [])).rejects.toMatchObject({
      name: 'TransportRateLimitError',
      providerId: 'baileys',
      method: 'createGroup',
      outcome: 'rejected'
    } satisfies Partial<TransportRateLimitError>);
  });

  it('owns community link and unlink mutations', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as Record<string, unknown>;
    await adapter.linkCommunityGroup('child@g.us', 'community@g.us');
    await adapter.unlinkCommunityGroup('child@g.us', 'community@g.us');

    expect(socket.communityLinkGroup).toHaveBeenCalledWith('child@g.us', 'community@g.us');
    expect(socket.communityUnlinkGroup).toHaveBeenCalledWith('child@g.us', 'community@g.us');
  });

  it('uses the bounded first-success Baileys link request plan', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
      groupMetadata: ReturnType<typeof vi.fn>;
    };

    await adapter.linkCommunityGroup('child@g.us', 'community@g.us');

    // The provider owns both sub_groups reads directly. Together with the exact
    // child and parent readiness reads, the raw link, and the post-mutation child
    // conflict fence, the successful path is a bounded six IQs without rc13's
    // hidden parent-metadata duplication.
    expect(socket.groupMetadata).toHaveBeenCalledTimes(3);
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'sub_groups'
    )).toHaveLength(2);
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'links'
    )).toHaveLength(1);
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'revoke'
    )).toHaveLength(0);
  });

  it('rejects an explicit different child parent even after an acknowledged link appears in the parent list', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      groupMetadata: ReturnType<typeof vi.fn>;
      communityFetchLinkedGroups: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    socket.communityFetchLinkedGroups
      .mockResolvedValueOnce({ linkedGroups: [] })
      .mockResolvedValueOnce({ linkedGroups: [{ id: 'child@g.us', subject: 'Child' }] });
    socket.groupMetadata
      .mockResolvedValueOnce({
        id: 'child@g.us',
        subject: 'Child',
        participants: [{ id: '351111111111@s.whatsapp.net', admin: 'admin' }]
      })
      .mockResolvedValueOnce({
        id: 'community@g.us',
        subject: 'Community',
        isCommunity: true,
        participants: [{ id: '351111111111@s.whatsapp.net', admin: 'admin' }]
      })
      .mockResolvedValueOnce({
        id: 'child@g.us',
        subject: 'Child',
        linkedParent: 'other-community@g.us',
        participants: [{ id: '351111111111@s.whatsapp.net', admin: 'admin' }]
      });

    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .rejects.toMatchObject({
        recoveryDisposition: 'operator_required',
        mutationDisposition: 'acknowledged',
        attempts: [{
          childParentCommunityJid: 'other-community@g.us',
          parentListsChild: true
        }]
      });
    expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1);
  });

  it('does not send an entry-less link IQ when the parent already lists the child', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
      communityFetchLinkedGroups: ReturnType<typeof vi.fn>;
    };
    socket.communityFetchLinkedGroups.mockResolvedValue({
      linkedGroups: [{ id: 'child@g.us', subject: 'Child' }]
    });

    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .resolves.toBeUndefined();
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'links'
    )).toHaveLength(0);
  });

  it.each([400, 429])(
    'classifies a definitive group-create rejection %s as retryable without a child checkpoint',
    async (statusCode) => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    const rejection = Object.assign(new Error('bad-request'), {
      isBoom: true,
      data: statusCode,
      output: {
        statusCode: 500,
        payload: {
          statusCode: 500,
          error: 'Internal Server Error',
          message: 'An internal server error occurred'
        },
        headers: {}
      }
    });
    expect(rejection).toMatchObject({
      isBoom: true,
      data: statusCode,
      output: { statusCode: 500 }
    });
    socket.query.mockRejectedValueOnce(rejection);

    const failure = await adapter.createCommunitySubgroupCandidate(
      'Sesimbra',
      'community@g.us',
      participantEvidence()
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TransportCommunitySubgroupPreCreateError);
    expect(failure).toMatchObject({
      stage: 'create_standalone',
      providerId: 'baileys',
      parentCommunityJid: 'community@g.us',
      certainty: 'not_created',
      retryableWithoutCheckpoint: true,
      details: {
        phase: 'group_create',
        title: 'Sesimbra',
        participantCount: 1,
        statusCode,
        serverError: 'bad-request'
      }
    });
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
    }
  );

  it.each([
    ['free-text error', new Error('bad-request')],
    ['HTTP-style output status', Object.assign(new Error('bad-request'), { output: { statusCode: 400 } })],
    ['non-Boom data status', Object.assign(new Error('bad-request'), { data: 400 })]
  ])('does not treat a %s as a definitive group-create rejection', async (_shape, rejection) => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    socket.query.mockRejectedValueOnce(rejection);

    await expect(adapter.createCommunitySubgroupCandidate(
      'Sesimbra',
      'community@g.us',
      participantEvidence()
    )).rejects.toMatchObject({
      stage: 'create_standalone',
      certainty: 'unknown',
      retryableWithoutCheckpoint: false,
      details: { phase: 'group_create' }
    });
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
  });

  it('does not claim a timed-out group create is safe to retry without a checkpoint', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    const applyAtomicCreate = socket.query;
    socket.query = vi.fn(async (...args: Parameters<typeof applyAtomicCreate>) => {
      await applyAtomicCreate(...args);
      throw new Error('Timed out waiting for group create response');
    });

    await expect(adapter.createCommunitySubgroupCandidate(
      'Sesimbra',
      'community@g.us',
      participantEvidence()
    )).rejects.toMatchObject({
      stage: 'create_standalone',
      certainty: 'unknown',
      retryableWithoutCheckpoint: false,
      details: { phase: 'group_create' }
    });
    expect(socket.query.mock.calls[0]?.[0]).toMatchObject({
      content: [{
        tag: 'create',
        content: expect.arrayContaining([{
          tag: 'linked_parent',
          attrs: { jid: 'community@g.us' }
        }])
      }]
    });
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
    expect(existsSync(path.join(authPath, 'community-mutation-ledger.json'))).toBe(false);
  });

  it('serializes community mutations inside the authoritative Baileys adapter', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });
    let releaseLink!: () => void;
    const linkGate = new Promise<void>((resolve) => {
      releaseLink = resolve;
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      communityLinkGroup: ReturnType<typeof vi.fn>;
      communityUnlinkGroup: ReturnType<typeof vi.fn>;
    };
    const applyLink = socket.communityLinkGroup;
    socket.communityLinkGroup = vi.fn(async (...args: [string, string]) => {
      await linkGate;
      await applyLink(...args);
    });

    const linking = adapter.linkCommunityGroup('child@g.us', 'community@g.us');
    await vi.waitFor(() => expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1));
    const unlinking = adapter.unlinkCommunityGroup('child@g.us', 'community@g.us');
    await Promise.resolve();
    expect(socket.communityUnlinkGroup).not.toHaveBeenCalled();

    releaseLink();
    await expect(linking).resolves.toBeUndefined();
    await expect(unlinking).resolves.toBeUndefined();
    expect(socket.communityUnlinkGroup).toHaveBeenCalledTimes(1);
  });

  it('generation-fences queued community mutations before operator unpair resets auth', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({ registered: true }));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });
    let releaseMutation!: () => void;
    const mutationGate = new Promise<void>((resolve) => {
      releaseMutation = resolve;
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      communityLinkGroup: ReturnType<typeof vi.fn>;
      logout: ReturnType<typeof vi.fn>;
    };
    const applyLink = socket.communityLinkGroup;
    socket.communityLinkGroup = vi.fn(async (...args: [string, string]) => {
      await mutationGate;
      await applyLink(...args);
    });

    const first = adapter.linkCommunityGroup('child-1@g.us', 'community@g.us');
    const second = adapter.linkCommunityGroup('child-2@g.us', 'community@g.us');
    void first.catch(() => undefined);
    void second.catch(() => undefined);
    await vi.waitFor(() => expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1));
    const unpairing = adapter.unpair();
    await Promise.resolve();
    expect(socket.logout).not.toHaveBeenCalled();

    releaseMutation();
    await expect(first).rejects.toThrow('lifecycle changed during community mutation');
    await expect(second).rejects.toThrow('lifecycle changed during community mutation');
    await expect(unpairing).resolves.toBeUndefined();
    expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1);
    expect(socket.logout).toHaveBeenCalledTimes(1);
    expect(existsSync(path.join(authPath, 'community-mutation-ledger.json'))).toBe(false);
  });

  it('generation-fences an in-flight community mutation before prepareLink resets auth', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({ registered: true }));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });
    let releaseMutation!: () => void;
    const mutationGate = new Promise<void>((resolve) => {
      releaseMutation = resolve;
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    const applyLink = socket.communityLinkGroup;
    socket.communityLinkGroup = vi.fn(async (...args: [string, string]) => {
      await mutationGate;
      await applyLink(...args);
    });

    const linking = adapter.linkCommunityGroup('child@g.us', 'community@g.us');
    void linking.catch(() => undefined);
    await vi.waitFor(() => expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1));
    const preparing = adapter.prepareLink();
    releaseMutation();

    await expect(linking).rejects.toThrow('lifecycle changed during community mutation');
    await expect(preparing).resolves.toBeUndefined();
    expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1);
    expect(existsSync(path.join(authPath, 'community-mutation-ledger.json'))).toBe(false);
  });

  it('fails closed when managed completion has no atomic fence to reload', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };

    await expect(adapter.linkCommunityGroup(
      'child@g.us',
      'community@g.us',
      [],
      [],
      { mutationPolicy: 'verify_only' }
    )).rejects.toMatchObject({
      mutationDisposition: 'not_attempted',
      recoveryDisposition: 'verify_only'
    });
    expect(readCommunityMutationLedger(authPath).entries).toEqual([
      expect.objectContaining({
        operation: 'link',
        childGroupJid: 'child@g.us',
        parentCommunityJid: 'community@g.us',
        state: 'verify_only',
        mutationEpoch: 1,
        observationCount: 1,
        negativeObservationCount: 1,
        lastMutationOutcome: 'not_attempted',
        readbackOnly: true
      })
    ]);
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'links'
    )).toHaveLength(0);
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
  });

  it('atomically creates a creator-only linked subgroup and fences later completion to readback', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      groupCreate: ReturnType<typeof vi.fn>;
      query: ReturnType<typeof vi.fn>;
      communityCreateGroup: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
      groupMetadata: ReturnType<typeof vi.fn>;
      communityFetchLinkedGroups: ReturnType<typeof vi.fn>;
    };

    await expect(adapter.createCommunitySubgroupCandidate(
      'Launch Crew',
      'community@g.us',
      participantEvidence()
    )).resolves.toEqual({
      chatId: '120363400000000001@g.us',
      title: 'Launch Crew',
      participants: {
        '351900000001@s.whatsapp.net': {
          statusCode: 200,
          message: 'Fresh group metadata confirmed the initiating creator as a member.',
          isGroupCreator: false,
          isInviteV4Sent: false,
          requiredCreatorMembershipStatus: 'membership_confirmed'
        }
      },
      intendedParentCommunityJid: 'community@g.us',
      requiredCreator: {
        identityId: 'creator-id',
        participantWid: '351900000001@s.whatsapp.net',
        evidenceDigest: expect.stringMatching(/^[a-f0-9]{64}$/)
      }
    });

    const createRequests = socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'create'
    );
    expect(createRequests).toHaveLength(1);
    expect(createRequests[0]?.[0]).toMatchObject({
      attrs: { to: '@g.us', type: 'set', xmlns: 'w:g2' },
      content: [{
        tag: 'create',
        attrs: { subject: 'Launch Crew' },
        content: [
          {
            tag: 'participant',
            attrs: { jid: '351900000001@s.whatsapp.net' }
          },
          {
            tag: 'linked_parent',
            attrs: { jid: 'community@g.us' }
          }
        ]
      }]
    });
    expect(socket.groupCreate).not.toHaveBeenCalled();
    expect(socket.communityCreateGroup).not.toHaveBeenCalled();
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
    expect(socket.communityFetchLinkedGroups).toHaveBeenCalledTimes(1);
    expect(socket.communityFetchLinkedGroups).toHaveBeenCalledWith('community@g.us');
    expect(socket.groupMetadata).toHaveBeenNthCalledWith(1, 'community@g.us');
    expect(socket.groupMetadata).toHaveBeenCalledWith('120363400000000001@g.us');
    expect(socket.groupMetadata.mock.invocationCallOrder[0]).toBeLessThan(
      socket.query.mock.invocationCallOrder[0] ?? Infinity
    );
    expect(socket.query.mock.invocationCallOrder[0]).toBeLessThan(
      socket.groupMetadata.mock.invocationCallOrder[1] ?? Infinity
    );

    expect(readCommunityMutationLedger(authPath)).toMatchObject({
      version: 1,
      entries: [{
        operation: 'link',
        childGroupJid: '120363400000000001@g.us',
        parentCommunityJid: 'community@g.us',
        state: 'verify_only',
        mutationEpoch: 1,
        observationCount: 0,
        negativeObservationCount: 0,
        lastMutationOutcome: 'not_attempted',
        readbackOnly: true
      }]
    });

    await expect(adapter.linkCommunityGroup(
      '120363400000000001@g.us',
      'community@g.us',
      [participantEvidence()]
    )).resolves.toBeUndefined();
    expect(readCommunityMutationLedger(authPath).entries).toEqual([
      expect.objectContaining({
        state: 'verify_only',
        mutationEpoch: 1,
        observationCount: 0,
        negativeObservationCount: 0,
        lastMutationOutcome: 'not_attempted',
        readbackOnly: true
      })
    ]);
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'links'
    )).toHaveLength(0);
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
  });

  it('waits for one-sided atomic parent propagation without sending a standalone link mutation', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
      communityFetchLinkedGroups: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    socket.communityFetchLinkedGroups.mockResolvedValue({ linkedGroups: [] });

    const candidate = await adapter.createCommunitySubgroupCandidate(
      'Launch Crew',
      'community@g.us',
      participantEvidence()
    );
    await expect(adapter.linkCommunityGroup(candidate.chatId, 'community@g.us'))
      .rejects.toMatchObject({
        mutationDisposition: 'not_attempted',
        recoveryDisposition: 'verify_only'
      });
    expect(readCommunityMutationLedger(authPath).entries).toEqual([
      expect.objectContaining({
        state: 'verify_only',
        mutationEpoch: 1,
        observationCount: 1,
        negativeObservationCount: 0,
        lastMutationOutcome: 'not_attempted'
      })
    ]);

    socket.communityFetchLinkedGroups.mockResolvedValue({
      linkedGroups: [{ id: candidate.chatId, subject: candidate.title }]
    });
    await expect(adapter.linkCommunityGroup(candidate.chatId, 'community@g.us'))
      .resolves.toBeUndefined();
    expect(readCommunityMutationLedger(authPath).entries).toEqual([
      expect.objectContaining({
        state: 'verify_only',
        mutationEpoch: 1,
        observationCount: 0,
        negativeObservationCount: 0,
        lastMutationOutcome: 'not_attempted',
        readbackOnly: true
      })
    ]);
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'links'
    )).toHaveLength(0);
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
  });

  it('checkpoints the exact atomic child when neither parent readback has propagated yet', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
      groupMetadata: ReturnType<typeof vi.fn>;
      communityFetchLinkedGroups: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    socket.groupMetadata.mockImplementation(async (jid: string) => jid === 'community@g.us'
      ? {
          id: jid,
          subject: 'Community',
          isCommunity: true,
          participants: [{ id: '351111111111@s.whatsapp.net', admin: 'admin' }]
        }
      : {
          id: jid,
          subject: 'Launch Crew',
          owner: '351111111111@s.whatsapp.net',
          participants: [
            { id: '351111111111@s.whatsapp.net', admin: 'superadmin' },
            { id: '351900000001@s.whatsapp.net' }
          ]
        });
    socket.communityFetchLinkedGroups.mockResolvedValue({ linkedGroups: [] });

    const failure = await adapter.createCommunitySubgroupCandidate(
      'Launch Crew',
      'community@g.us',
      participantEvidence()
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TransportCommunitySubgroupCandidateCreationError);
    expect(failure).toMatchObject({
      mutationDisposition: 'not_attempted',
      recoveryDisposition: 'verify_only',
      created: {
        chatId: '120363400000000001@g.us',
        intendedParentCommunityJid: 'community@g.us',
        participants: {
          '351900000001@s.whatsapp.net': {
            requiredCreatorMembershipStatus: 'technical_retry_pending'
          }
        }
      }
    });
    expect(readCommunityMutationLedger(authPath).entries).toEqual([
      expect.objectContaining({
        operation: 'link',
        childGroupJid: '120363400000000001@g.us',
        parentCommunityJid: 'community@g.us',
        state: 'verify_only',
        mutationEpoch: 1,
        observationCount: 0,
        negativeObservationCount: 0,
        lastMutationOutcome: 'not_attempted',
        readbackOnly: true
      })
    ]);
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'create'
    )).toHaveLength(1);
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'links'
    )).toHaveLength(0);
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
  });

  it('fails closed after stable negative atomic-link readback without restoring the mutation budget', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
      groupMetadata: ReturnType<typeof vi.fn>;
      communityFetchLinkedGroups: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    const candidate = await adapter.createCommunitySubgroupCandidate(
      'Launch Crew',
      'community@g.us',
      participantEvidence()
    );

    socket.communityFetchLinkedGroups.mockResolvedValue({ linkedGroups: [] });
    socket.groupMetadata.mockImplementation(async (jid: string) => jid === 'community@g.us'
      ? {
          id: jid,
          subject: 'Community',
          isCommunity: true,
          participants: [{ id: '351111111111@s.whatsapp.net', admin: 'admin' }]
        }
      : {
          id: jid,
          subject: 'Launch Crew',
          owner: '351111111111@s.whatsapp.net',
          participants: [
            { id: '351111111111@s.whatsapp.net', admin: 'superadmin' },
            { id: '351900000001@s.whatsapp.net' }
          ]
        });

    await expect(adapter.linkCommunityGroup(candidate.chatId, 'community@g.us'))
      .rejects.toMatchObject({
        mutationDisposition: 'not_attempted',
        recoveryDisposition: 'verify_only'
      });
    await expect(adapter.linkCommunityGroup(candidate.chatId, 'community@g.us'))
      .rejects.toMatchObject({
        mutationDisposition: 'not_attempted',
        recoveryDisposition: 'operator_required'
      });
    expect(readCommunityMutationLedger(authPath).entries).toEqual([
      expect.objectContaining({
        state: 'operator_required',
        mutationEpoch: 1,
        observationCount: 2,
        negativeObservationCount: 2,
        lastMutationOutcome: 'not_attempted'
      })
    ]);
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'links'
    )).toHaveLength(0);
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
  });

  it('retains the atomic-link verification fence across an adapter restart', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const firstBaileys = fakeBaileysModule([], {
      connectionUpdates: [{ connection: 'open' }]
    });
    const firstAdapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => firstBaileys
    });

    await firstAdapter.start({});
    const candidate = await firstAdapter.createCommunitySubgroupCandidate(
      'Launch Crew',
      'community@g.us',
      participantEvidence()
    );
    expect(readCommunityMutationLedger(authPath).entries).toHaveLength(1);
    await firstAdapter.stop();

    const secondBaileys = fakeBaileysModule([], {
      connectionUpdates: [{ connection: 'open' }]
    });
    const secondAdapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => secondBaileys
    });
    await secondAdapter.start({});

    const secondSocket = (secondBaileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
      groupMetadata: ReturnType<typeof vi.fn>;
      communityFetchLinkedGroups: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    secondSocket.communityFetchLinkedGroups.mockResolvedValue({
      linkedGroups: [{ id: candidate.chatId, subject: candidate.title }]
    });
    secondSocket.groupMetadata.mockResolvedValue({
      id: candidate.chatId,
      subject: candidate.title,
      linkedParent: 'community@g.us',
      participants: [{ id: '351111111111@s.whatsapp.net', admin: 'superadmin' }]
    });

    await expect(secondAdapter.linkCommunityGroup(candidate.chatId, 'community@g.us'))
      .resolves.toBeUndefined();
    expect(readCommunityMutationLedger(authPath).entries).toEqual([
      expect.objectContaining({
        state: 'verify_only',
        mutationEpoch: 1,
        observationCount: 0,
        negativeObservationCount: 0,
        lastMutationOutcome: 'not_attempted',
        readbackOnly: true
      })
    ]);
    expect(secondSocket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'links'
    )).toHaveLength(0);
    expect(secondSocket.communityLinkGroup).not.toHaveBeenCalled();

    await secondAdapter.stop();
    const thirdBaileys = fakeBaileysModule([], {
      connectionUpdates: [{ connection: 'open' }]
    });
    const thirdAdapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => thirdBaileys
    });
    await thirdAdapter.start({});
    const thirdSocket = (thirdBaileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };

    await expect(thirdAdapter.linkCommunityGroup(candidate.chatId, 'community@g.us'))
      .rejects.toMatchObject({
        mutationDisposition: 'not_attempted',
        recoveryDisposition: 'verify_only'
      });
    await expect(thirdAdapter.linkCommunityGroup(candidate.chatId, 'community@g.us'))
      .rejects.toMatchObject({
        mutationDisposition: 'not_attempted',
        recoveryDisposition: 'operator_required'
      });
    expect(readCommunityMutationLedger(authPath).entries).toEqual([
      expect.objectContaining({
        state: 'operator_required',
        mutationEpoch: 1,
        observationCount: 2,
        negativeObservationCount: 2,
        lastMutationOutcome: 'not_attempted',
        readbackOnly: true
      })
    ]);
    expect(thirdSocket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'links'
    )).toHaveLength(0);
    expect(thirdSocket.communityLinkGroup).not.toHaveBeenCalled();
  });

  it('includes an IAS-authorized LID-keyed trusted-contact token in the creator create row', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      authState: { keys: { get: ReturnType<typeof vi.fn> } };
      query: ReturnType<typeof vi.fn>;
      groupCreate: ReturnType<typeof vi.fn>;
    };
    const privacyToken = Buffer.from('trusted-contact-token');
    socket.authState.keys.get.mockResolvedValue({
      '118000720031768@lid': {
        token: privacyToken,
        timestamp: Math.floor(Date.now() / 1000)
      }
    });
    const evidence = participantEvidence(
      'creator-id',
      '351900000001@s.whatsapp.net',
      '118000720031768@lid'
    );

    await expect(adapter.createCommunitySubgroupCandidate(
      'Launch Crew',
      'community@g.us',
      evidence
    )).resolves.toMatchObject({
      requiredCreator: {
        identityId: 'creator-id',
        participantWid: '351900000001@s.whatsapp.net'
      }
    });

    expect(socket.authState.keys.get).toHaveBeenCalledWith('tctoken', [
      '118000720031768@lid'
    ]);
    const createRequest = socket.query.mock.calls.find(
      ([request]) => request.content?.[0]?.tag === 'create'
    )?.[0];
    expect(createRequest).toMatchObject({
      content: [{
        content: [
          {
            tag: 'participant',
            attrs: { jid: '351900000001@s.whatsapp.net' },
            content: [{ tag: 'privacy', attrs: {}, content: privacyToken }]
          },
          {
            tag: 'linked_parent',
            attrs: { jid: 'community@g.us' }
          }
        ]
      }]
    });
    expect(socket.groupCreate).not.toHaveBeenCalled();
  });

  it('fails before any create IQ when token lookup returns data outside the IAS-selected key', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      authState: { keys: { get: ReturnType<typeof vi.fn> } };
      query: ReturnType<typeof vi.fn>;
      groupCreate: ReturnType<typeof vi.fn>;
    };
    const timestamp = Math.floor(Date.now() / 1000);
    socket.authState.keys.get.mockResolvedValue({
      '118000720031768@lid': { token: Buffer.from('lid-token'), timestamp },
      '351900000001@s.whatsapp.net': { token: Buffer.from('pn-token'), timestamp }
    });

    await expect(adapter.createCommunitySubgroupCandidate(
      'Launch Crew',
      'community@g.us',
      participantEvidence(
        'creator-id',
        '351900000001@s.whatsapp.net',
        '118000720031768@lid'
      )
    )).rejects.toMatchObject({
      certainty: 'not_created',
      retryableWithoutCheckpoint: true,
      details: {
        phase: 'group_create',
        serverError: expect.stringContaining('outside the IAS-selected storage JID')
      }
    });
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'create'
    )).toHaveLength(0);
    expect(socket.groupCreate).not.toHaveBeenCalled();
  });

  it('generation-fences candidate preparation before the raw create IQ', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });
    let releaseTokenLookup!: () => void;
    const tokenLookupGate = new Promise<void>((resolve) => {
      releaseTokenLookup = resolve;
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      authState: { keys: { get: ReturnType<typeof vi.fn> } };
      query: ReturnType<typeof vi.fn>;
    };
    socket.authState.keys.get.mockImplementation(async () => {
      await tokenLookupGate;
      return {};
    });

    const candidate = adapter.createCommunitySubgroupCandidate(
      'Launch Crew',
      'community@g.us',
      participantEvidence()
    );
    void candidate.catch(() => undefined);
    await vi.waitFor(() => expect(socket.authState.keys.get).toHaveBeenCalledTimes(1));
    const preparing = adapter.prepareLink();
    releaseTokenLookup();

    await expect(candidate).rejects.toMatchObject({
      certainty: 'not_created',
      retryableWithoutCheckpoint: true,
      details: { phase: 'group_create' }
    });
    await expect(preparing).resolves.toBeUndefined();
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'create'
    )).toHaveLength(0);
  });

  it('checkpoints a technical creator outcome when the socket generation changes after raw creation', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });
    let releaseCreateResponse!: () => void;
    const createResponseGate = new Promise<void>((resolve) => {
      releaseCreateResponse = resolve;
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
    };
    const rawQuery = socket.query;
    socket.query = vi.fn(async (...args: Parameters<typeof rawQuery>) => {
      const result = await rawQuery(...args);
      const request = args[0] as { content?: Array<{ tag?: string }> };
      if (request.content?.[0]?.tag === 'create') {
        await createResponseGate;
      }
      return result;
    });

    const candidate = adapter.createCommunitySubgroupCandidate(
      'Launch Crew',
      'community@g.us',
      participantEvidence()
    );
    void candidate.catch(() => undefined);
    await vi.waitFor(() => expect(rawQuery.mock.calls.some(
      ([request]) => request.content?.[0]?.tag === 'create'
    )).toBe(true));
    const preparing = adapter.prepareLink();
    releaseCreateResponse();

    await expect(candidate).rejects.toMatchObject({
      mutationDisposition: 'not_attempted',
      recoveryDisposition: 'operator_required',
      created: {
        chatId: '120363400000000001@g.us',
        participants: {
          '351900000001@s.whatsapp.net': {
            requiredCreatorMembershipStatus: 'technical_retry_pending'
          }
        }
      }
    });
    await expect(preparing).resolves.toBeUndefined();
    expect(existsSync(path.join(authPath, 'community-mutation-ledger.json'))).toBe(false);

    const recoveryBaileys = fakeBaileysModule([], {
      connectionUpdates: [{ connection: 'open' }]
    });
    const recoveryAdapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => recoveryBaileys
    });
    await recoveryAdapter.start({});
    const recoverySocket = (recoveryBaileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    await expect(recoveryAdapter.linkCommunityGroup(
      '120363400000000001@g.us',
      'community@g.us',
      [],
      [],
      { mutationPolicy: 'verify_only' }
    )).rejects.toMatchObject({
      mutationDisposition: 'not_attempted',
      recoveryDisposition: 'verify_only'
    });
    expect(readCommunityMutationLedger(authPath).entries).toEqual([
      expect.objectContaining({
        operation: 'link',
        childGroupJid: '120363400000000001@g.us',
        parentCommunityJid: 'community@g.us',
        mutationEpoch: 1,
        readbackOnly: true
      })
    ]);
    expect(recoverySocket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'links'
    )).toHaveLength(0);
    expect(recoverySocket.communityLinkGroup).not.toHaveBeenCalled();
  });

  it('uses fresh creator membership as final truth after a provisional raw 403', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [{ connection: 'open' }],
      candidateCreatorResponse: {
        errorCode: 403,
        addRequest: { code: 'pending-code', expiration: '1786500000' }
      }
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const candidate = await adapter.createCommunitySubgroupCandidate(
      'Launch Crew',
      'community@g.us',
      participantEvidence()
    );

    expect(candidate.participants['351900000001@s.whatsapp.net']).toEqual({
      statusCode: 200,
      message: expect.stringMatching(
        /Fresh group metadata confirmed.*Raw create outcome:.*pending invite evidence/
      ),
      isGroupCreator: false,
      isInviteV4Sent: false,
      requiredCreatorMembershipStatus: 'membership_confirmed'
    });
  });

  it('creates a community from the raw IQ result without a lossy metadata read', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });
    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
      groupMetadata: ReturnType<typeof vi.fn>;
      communityCreate?: ReturnType<typeof vi.fn>;
    };
    socket.groupMetadata.mockRejectedValue(new Error('post-create metadata read must not run'));

    await expect(adapter.createCommunity('Launch Community', {
      description: 'Description'
    })).resolves.toEqual({
      chatId: '120363400000000001@g.us',
      title: 'Launch Community',
      description: 'Description'
    });

    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'create'
    )).toHaveLength(1);
    expect(socket.groupMetadata).not.toHaveBeenCalled();
    expect(socket.communityCreate).toBeUndefined();
  });

  it('returns a created subgroup candidate while observing a creator-row 429', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [{ connection: 'open' }],
      candidateCreatorResponse: { errorCode: 429 }
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });
    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      groupMetadata: ReturnType<typeof vi.fn>;
      communityFetchLinkedGroups: ReturnType<typeof vi.fn>;
    };

    const candidate = await adapter.createCommunitySubgroupCandidate(
      'Launch Crew',
      'community@g.us',
      participantEvidence()
    );

    expect(candidate.participants['351900000001@s.whatsapp.net']?.statusCode).toBe(429);
    expect(consumeTransportRateLimitObservation(candidate)).toMatchObject({
      providerId: 'baileys',
      method: 'createCommunitySubgroupCandidate',
      outcome: 'rejected'
    });
    expect(socket.groupMetadata).toHaveBeenCalledTimes(1);
    expect(socket.communityFetchLinkedGroups).not.toHaveBeenCalled();
  });

  it('checkpoints the exact created child when raw creator aliases contradict IAS', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [{ connection: 'open' }],
      candidateCreatorResponse: {
        jid: '118000720031768@lid',
        phoneNumber: '351999999999@s.whatsapp.net'
      }
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    const failure = await adapter.createCommunitySubgroupCandidate(
      'Launch Crew',
      'community@g.us',
      participantEvidence(
        'creator-id',
        '351900000001@s.whatsapp.net',
        '118000720031768@lid'
      )
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TransportCommunitySubgroupCandidateCreationError);
    expect(failure).toMatchObject({
      recoveryDisposition: 'creator_membership_verify_only',
      mutationDisposition: 'not_attempted',
      created: {
        chatId: '120363400000000001@g.us',
        participants: {
          '351900000001@s.whatsapp.net': {
            requiredCreatorMembershipStatus: 'initial_create_missing'
          }
        },
        requiredCreator: {
          identityId: 'creator-id',
          participantWid: '351900000001@s.whatsapp.net'
        }
      }
    });
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'create'
    )).toHaveLength(1);
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'links'
    )).toHaveLength(0);
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
    expect(readCommunityMutationLedger(authPath).entries).toEqual([
      expect.objectContaining({
        operation: 'link',
        childGroupJid: '120363400000000001@g.us',
        parentCommunityJid: 'community@g.us',
        state: 'verify_only',
        mutationEpoch: 1,
        lastMutationOutcome: 'not_attempted'
      })
    ]);
  });

  it('returns the exact checkpointable candidate when fresh metadata does not contain the initiating creator', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      groupMetadata: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    socket.groupMetadata
      .mockResolvedValueOnce({
        id: 'community@g.us',
        subject: 'Community',
        isCommunity: true,
        participants: [{ id: '351111111111@s.whatsapp.net', admin: 'admin' }]
      })
      .mockResolvedValueOnce({
        id: '120363400000000001@g.us',
        subject: 'Launch Crew',
        owner: '351111111111@s.whatsapp.net',
        linkedParent: 'community@g.us',
        participants: [{ id: '351111111111@s.whatsapp.net', admin: 'superadmin' }]
      });

    const candidate = await adapter.createCommunitySubgroupCandidate(
      'Launch Crew',
      'community@g.us',
      participantEvidence()
    );

    expect(candidate).toMatchObject({
      chatId: '120363400000000001@g.us',
      intendedParentCommunityJid: 'community@g.us',
      participants: {
        '351900000001@s.whatsapp.net': {
          message: expect.stringContaining('did not confirm the initiating creator as a member'),
          isInviteV4Sent: false,
          requiredCreatorMembershipStatus: 'initial_create_missing'
        }
      }
    });
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
  });

  it('rejects an invalid parent before creator-only group creation', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      groupCreate: ReturnType<typeof vi.fn>;
      query: ReturnType<typeof vi.fn>;
    };
    await expect(adapter.createCommunitySubgroupCandidate(
      'Launch Crew',
      '351900000002@s.whatsapp.net',
      participantEvidence()
    )).rejects.toMatchObject({
      certainty: 'not_created',
      details: { phase: 'validate_request' }
    });
    expect(socket.groupCreate).not.toHaveBeenCalled();
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'create'
    )).toHaveLength(0);
  });

  it.each([
    ['non-community parent', {
      id: 'community@g.us',
      subject: 'Ordinary group',
      participants: [{ id: '351111111111@s.whatsapp.net', admin: 'admin' }]
    }, 'parent_not_community'],
    ['non-admin account', {
      id: 'community@g.us',
      subject: 'Community',
      isCommunity: true,
      participants: [{ id: '351111111111@s.whatsapp.net' }]
    }, 'parent_bot_not_admin']
  ])('fails closed on a %s before creator-only group creation', async (_label, metadata, blockerCode) => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      groupCreate: ReturnType<typeof vi.fn>;
      groupMetadata: ReturnType<typeof vi.fn>;
      query: ReturnType<typeof vi.fn>;
    };
    socket.groupMetadata.mockResolvedValue(metadata);

    await expect(adapter.createCommunitySubgroupCandidate(
      'Launch Crew',
      'community@g.us',
      participantEvidence()
    )).rejects.toMatchObject({
      certainty: 'not_created',
      details: {
        phase: 'validate_parent',
        serverError: expect.stringContaining(blockerCode === 'parent_not_community'
          ? 'not a WhatsApp community parent'
          : 'not an admin')
      }
    });
    expect(socket.groupCreate).not.toHaveBeenCalled();
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'create'
    )).toHaveLength(0);
  });

  it('clears one exact creator pending invite without issuing a community link IQ', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };

    await expect(adapter.clearCommunityPendingInviteV4Participants(
      'child@g.us',
      [participantEvidence('creator-id', '351900000001@s.whatsapp.net', '93467279667268@lid')]
    )).resolves.toEqual({
      childGroupJid: 'child@g.us',
      participants: [{
        identityId: 'creator-id',
        requestedWid: '351900000001@s.whatsapp.net',
        observed: { jid: '351900000001@s.whatsapp.net' },
        status: 'already_absent'
      }]
    });
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'revoke'
    )).toHaveLength(1);
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'links'
    )).toHaveLength(0);
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
  });

  it('revokes only exact persisted invite-v4 evidence before the sole link IQ', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    let nowMs = 10_000;
    const sleep = vi.fn(async (milliseconds: number) => {
      nowMs += milliseconds;
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys,
      nativeGroupMutationPacer: new NativeGroupMutationPacer({
        now: () => nowMs,
        policy: () => ({ quietPeriodMs: 2_000, jitterMs: 500 }),
        random: () => 0.5,
        sleep
      })
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    await adapter.linkCommunityGroup(
      'child@g.us',
      'community@g.us',
      [],
      [{
        participantEvidence: participantEvidence(
          'creator-id',
          '351900000001@s.whatsapp.net',
          '93467279667268@lid'
        ),
        providerWid: '93467279667268@lid'
      }]
    );

    const mutationTags = socket.query.mock.calls
      .map(([request]) => request.content?.[0]?.tag)
      .filter((tag) => tag === 'revoke' || tag === 'links');
    expect(mutationTags).toEqual(['revoke', 'links']);
    const revokeRequest = socket.query.mock.calls.find(
      ([request]) => request.content?.[0]?.tag === 'revoke'
    )?.[0];
    expect(revokeRequest).toMatchObject({
      attrs: { to: 'child@g.us' },
      content: [{
        tag: 'revoke',
        content: [{ attrs: { jid: '93467279667268@lid' } }]
      }]
    });
    expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(2_250, expect.any(AbortSignal));
  });

  it('retains exact invite-v4 evidence across epoch-zero readback reconciliation', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys,
      nativeGroupMutationPacer: new NativeGroupMutationPacer({
        policy: () => ({ quietPeriodMs: 0, jitterMs: 0 })
      })
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
      communityFetchLinkedGroups: ReturnType<typeof vi.fn>;
    };
    socket.communityFetchLinkedGroups.mockRejectedValueOnce(
      new Error('parent linked-group view temporarily unavailable')
    );
    const invoke = () => adapter.linkCommunityGroup(
      'child@g.us',
      'community@g.us',
      [],
      [{
        participantEvidence: participantEvidence(
          'creator-id',
          '351900000001@s.whatsapp.net',
          '93467279667268@lid'
        ),
        providerWid: '93467279667268@lid'
      }]
    );

    await expect(invoke()).rejects.toMatchObject({ recoveryDisposition: 'verify_only' });
    await expect(invoke()).rejects.toMatchObject({ recoveryDisposition: 'verify_only' });
    await expect(invoke()).rejects.toMatchObject({ recoveryDisposition: 'mutation_allowed' });
    await expect(invoke()).resolves.toBeUndefined();

    const mutationTags = socket.query.mock.calls
      .map(([request]) => request.content?.[0]?.tag)
      .filter((tag) => tag === 'revoke' || tag === 'links');
    expect(mutationTags).toEqual(['revoke', 'links']);
    expect(socket.query.mock.calls.find(
      ([request]) => request.content?.[0]?.tag === 'revoke'
    )?.[0]).toMatchObject({
      content: [{ content: [{ attrs: { jid: '93467279667268@lid' } }] }]
    });
  });

  it('bounds ambiguous invite-v4 revocation retries and leaves ordinary link calls halted', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
    };
    const query = socket.query;
    socket.query = vi.fn(async (request) => {
      if (request.content?.[0]?.tag === 'revoke') {
        throw new Error('revoke response lost');
      }
      return query(request);
    });
    const invoke = () => adapter.linkCommunityGroup(
      'child@g.us',
      'community@g.us',
      [],
      [{
        participantEvidence: participantEvidence(
          'creator-id',
          '351900000001@s.whatsapp.net',
          '93467279667268@lid'
        ),
        providerWid: '93467279667268@lid'
      }]
    );

    await expect(invoke()).rejects.toMatchObject({ recoveryDisposition: 'verify_only' });
    await expect(invoke()).rejects.toMatchObject({ recoveryDisposition: 'verify_only' });
    await expect(invoke()).rejects.toMatchObject({ recoveryDisposition: 'mutation_allowed' });
    await expect(invoke()).rejects.toMatchObject({ recoveryDisposition: 'operator_required' });
    await expect(invoke()).rejects.toMatchObject({ recoveryDisposition: 'operator_required' });
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'revoke'
    )).toHaveLength(2);
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'links'
    )).toHaveLength(0);
  });

  it.each([400, 433])('surfaces nested link-row refusal %s as not attempted without a second IQ', async (statusCode) => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    const originalQuery = socket.query;
    socket.query = vi.fn(async (request) => {
      if (request.content?.[0]?.tag !== 'links') {
        return originalQuery(request);
      }
      return {
        tag: 'iq',
        attrs: { id: request.attrs.id, type: 'result', from: 'community@g.us' },
        content: [{
          tag: 'links',
          attrs: {},
          content: [{
            tag: 'link',
            attrs: { link_type: 'sub_group' },
            content: [{ tag: 'group', attrs: { jid: 'child@g.us', error: String(statusCode) } }]
          }]
        }]
      };
    });

    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .rejects.toMatchObject({
        mutationDisposition: 'not_attempted',
        recoveryDisposition: 'operator_required',
        cause: expect.objectContaining({ statusCode })
      });
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'links'
    )).toHaveLength(1);
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
    expect(readCommunityMutationLedger(authPath).entries).toEqual([
      expect.objectContaining({
        state: 'operator_required',
        mutationEpoch: 1,
        lastMutationOutcome: 'rejected'
      })
    ]);
  });

  it('accepts a failed link response only when Baileys readback proves the link', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    const applyLink = socket.communityLinkGroup;
    socket.communityLinkGroup = vi.fn(async (...args: [string, string]) => {
      await applyLink(...args);
      throw new Error('rate-overlimit after apply');
    });

    await expect(adapter.linkCommunityGroup(
      'child@g.us',
      'community@g.us'
    )).resolves.toBeUndefined();
  });

  it('preserves a created candidate when fresh Baileys metadata cannot identify it', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      groupMetadata: ReturnType<typeof vi.fn>;
      communityFetchLinkedGroups: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    socket.groupMetadata
      .mockResolvedValueOnce({
        id: 'community@g.us',
        subject: 'Community',
        isCommunity: true,
        participants: [{ id: '351111111111@s.whatsapp.net', admin: 'admin' }]
      })
      .mockRejectedValueOnce(new Error('group metadata has not propagated'));

    const failure = await adapter.createCommunitySubgroupCandidate(
      'Launch Crew',
      'community@g.us',
      participantEvidence()
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TransportCommunitySubgroupCandidateCreationError);
    expect(failure).toMatchObject({
      created: {
        chatId: '120363400000000001@g.us',
        participants: {
          '351900000001@s.whatsapp.net': {
            requiredCreatorMembershipStatus: 'technical_retry_pending'
          }
        }
      },
      intendedParentCommunityJid: 'community@g.us'
    });
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
    expect(readCommunityMutationLedger(authPath).entries).toEqual([
      expect.objectContaining({
        operation: 'link',
        childGroupJid: '120363400000000001@g.us',
        parentCommunityJid: 'community@g.us',
        state: 'verify_only',
        mutationEpoch: 1,
        lastMutationOutcome: 'not_attempted'
      })
    ]);
  });

  it('persists a real 429 and never sends a second automatic mutation', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const firstBaileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const firstAdapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => firstBaileys
    });

    await firstAdapter.start({});
    const firstSocket = (firstBaileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    firstSocket.communityLinkGroup.mockRejectedValueOnce(baileysIqRejection(429, 'rate-overlimit'));

    const firstFailure = await firstAdapter.linkCommunityGroup(
      'child@g.us',
      'community@g.us'
    ).catch((error: unknown) => error);

    expect(firstFailure).toBeInstanceOf(TransportCommunityLinkError);
    expect(firstFailure).toMatchObject({
      recoveryDisposition: 'verify_only',
      mutationDisposition: 'outcome_unknown'
    });
    expect(firstSocket.communityLinkGroup).toHaveBeenCalledTimes(1);
    expect((firstSocket as unknown as { query: ReturnType<typeof vi.fn> }).query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'sub_groups'
    )).toHaveLength(1);
    expect(readCommunityMutationLedger(authPath).entries).toEqual([
      expect.objectContaining({
        state: 'verify_only',
        mutationEpoch: 1,
        observationCount: 0,
        negativeObservationCount: 0,
        lastMutationOutcome: 'rate_overlimit'
      })
    ]);

    await firstAdapter.stop();
    const secondBaileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const secondAdapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => secondBaileys
    });
    await secondAdapter.start({});
    const secondSocket = (secondBaileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };

    const transition = await secondAdapter.linkCommunityGroup(
      'child@g.us',
      'community@g.us'
    ).catch((error: unknown) => error);
    expect(transition).toBeInstanceOf(TransportCommunityLinkError);
    expect(transition).toMatchObject({ recoveryDisposition: 'verify_only' });
    expect(secondSocket.communityLinkGroup).not.toHaveBeenCalled();
    expect(readCommunityMutationLedger(authPath).entries).toEqual([
      expect.objectContaining({
        state: 'verify_only',
        mutationEpoch: 1,
        observationCount: 1,
        negativeObservationCount: 1
      })
    ]);
  });

  it('defers verification when an acknowledged link readback is rate-limited', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });
    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    const query = socket.query;
    let parentReadCount = 0;
    socket.query = vi.fn(async (request) => {
      if (request.content?.[0]?.tag === 'sub_groups' && ++parentReadCount === 2) {
        throw baileysIqRejection(429, 'opaque provider rejection');
      }
      return query(request);
    });

    const failure = await adapter.linkCommunityGroup(
      'child@g.us',
      'community@g.us'
    ).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(TransportCommunityLinkError);
    expect(failure).toMatchObject({
      mutationDisposition: 'acknowledged',
      recoveryDisposition: 'verify_only',
      cause: expect.objectContaining({ statusCode: 429 })
    });
    expect(socket.communityLinkGroup).toHaveBeenCalledOnce();
    expect(parentReadCount).toBe(2);
    expect(readCommunityMutationLedger(authPath).entries).toEqual([
      expect.objectContaining({
        state: 'verify_only',
        lastMutationOutcome: 'acknowledged',
        observationCount: 0
      })
    ]);
  });

  it('converges an acknowledged delayed link by readback without sending another mutation', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      groupMetadata: ReturnType<typeof vi.fn>;
      communityFetchLinkedGroups: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    socket.communityLinkGroup = vi.fn(async () => undefined);

    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .rejects.toMatchObject({
        recoveryDisposition: 'verify_only',
        mutationDisposition: 'acknowledged'
      });
    expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1);

    socket.groupMetadata.mockResolvedValue({
      id: 'child@g.us',
      subject: 'Child',
      participants: [],
      linkedParent: 'community@g.us'
    });
    socket.communityFetchLinkedGroups.mockResolvedValue({
      linkedGroups: [{ id: 'child@g.us', subject: 'Child' }]
    });
    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .resolves.toBeUndefined();
    expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1);
    expect(readCommunityMutationLedger(authPath).entries).toEqual([]);
  });

  it('caps a never-applied link at one semantic mutation and then requires an operator', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    socket.communityLinkGroup = vi.fn(async () => undefined);

    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .rejects.toMatchObject({ recoveryDisposition: 'verify_only' });
    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .rejects.toMatchObject({ recoveryDisposition: 'operator_required' });
    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .rejects.toMatchObject({ recoveryDisposition: 'operator_required' });
    expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1);
    expect(readCommunityMutationLedger(authPath).entries).toEqual([
      expect.objectContaining({
        state: 'operator_required',
        mutationEpoch: 1,
        lastMutationOutcome: 'acknowledged'
      })
    ]);
  });

  it('rearms a never-attempted epoch-zero operator halt only after strict unlinked readback', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(
      path.join(authPath, 'community-mutation-ledger.json'),
      JSON.stringify({
        version: 1,
        entries: [{
          operation: 'link',
          childGroupJid: 'child@g.us',
          parentCommunityJid: 'community@g.us',
          state: 'operator_required',
          mutationEpoch: 0,
          observationCount: 3,
          negativeObservationCount: 0,
          lastMutationOutcome: 'not_attempted',
          recordedAt: '2026-08-09T12:00:00.000Z'
        }]
      })
    );
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };

    await expect(adapter.rearmNeverAttemptedCommunitySubgroupLink(
      'child@g.us',
      'community@g.us'
    )).resolves.toMatchObject({
      childGroupJid: 'child@g.us',
      parentCommunityJid: 'community@g.us',
      mutationDisposition: 'not_attempted',
      recoveryDisposition: 'mutation_allowed',
      evidence: {
        childParentCommunityJid: null,
        parentListsChild: false
      }
    });
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'links'
    )).toHaveLength(0);
    expect(readCommunityMutationLedger(authPath).entries).toEqual([
      expect.objectContaining({
        state: 'mutation_allowed',
        mutationEpoch: 0,
        lastMutationOutcome: 'not_attempted'
      })
    ]);

    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .resolves.toBeUndefined();
    expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1);
    expect(readCommunityMutationLedger(authPath).entries).toEqual([]);
  });

  it('does not persist an explicit rearm across a lifecycle change during parent readback', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(
      path.join(authPath, 'community-mutation-ledger.json'),
      JSON.stringify({
        version: 1,
        entries: [{
          operation: 'link',
          childGroupJid: 'child@g.us',
          parentCommunityJid: 'community@g.us',
          state: 'operator_required',
          mutationEpoch: 0,
          observationCount: 3,
          negativeObservationCount: 0,
          lastMutationOutcome: 'not_attempted',
          recordedAt: '2026-08-09T12:00:00.000Z'
        }]
      })
    );
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });
    let releaseParentRead!: () => void;
    const parentReadGate = new Promise<void>((resolve) => {
      releaseParentRead = resolve;
    });
    let noteParentReadStarted!: () => void;
    const parentReadStarted = new Promise<void>((resolve) => {
      noteParentReadStarted = resolve;
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
    };
    const query = socket.query;
    socket.query = vi.fn(async (request) => {
      if (request.content?.[0]?.tag === 'sub_groups') {
        noteParentReadStarted();
        await parentReadGate;
      }
      return query(request);
    });

    const rearming = adapter.rearmNeverAttemptedCommunitySubgroupLink(
      'child@g.us',
      'community@g.us'
    );
    await parentReadStarted;
    const stopping = adapter.stop();
    releaseParentRead();

    await expect(rearming).rejects.toBeInstanceOf(TransportProviderUnavailableError);
    await stopping;
    expect(readCommunityMutationLedger(authPath).entries).toEqual([
      expect.objectContaining({
        state: 'operator_required',
        mutationEpoch: 0,
        lastMutationOutcome: 'not_attempted'
      })
    ]);
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'links'
    )).toHaveLength(0);
  });

  it.each(['acknowledged', 'outcome_unknown'] as const)(
    'keeps an epoch-zero %s operator halt immutable despite strict unlinked readback',
    async (lastMutationOutcome) => {
      const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
      writeFileSync(
        path.join(authPath, 'community-mutation-ledger.json'),
        JSON.stringify({
          version: 1,
          entries: [{
            operation: 'link',
            childGroupJid: 'child@g.us',
            parentCommunityJid: 'community@g.us',
            state: 'operator_required',
            mutationEpoch: 0,
            observationCount: 3,
            negativeObservationCount: 0,
            lastMutationOutcome,
            recordedAt: '2026-08-09T12:00:00.000Z'
          }]
        })
      );
      const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
      const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
        authPath,
        importBaileys: async () => baileys
      });

      await adapter.start({});
      const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
        query: ReturnType<typeof vi.fn>;
      };

      await expect(adapter.rearmNeverAttemptedCommunitySubgroupLink(
        'child@g.us',
        'community@g.us'
      ))
        .rejects.toMatchObject({ recoveryDisposition: 'operator_required' });
      expect(socket.query.mock.calls.filter(
        ([request]) => request.content?.[0]?.tag === 'links'
      )).toHaveLength(0);
      expect(readCommunityMutationLedger(authPath).entries).toEqual([
        expect.objectContaining({ state: 'operator_required', lastMutationOutcome })
      ]);
    }
  );

  it('keeps a never-attempted operator halt immutable when child metadata conflicts', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(
      path.join(authPath, 'community-mutation-ledger.json'),
      JSON.stringify({
        version: 1,
        entries: [{
          operation: 'link',
          childGroupJid: 'child@g.us',
          parentCommunityJid: 'community@g.us',
          state: 'operator_required',
          mutationEpoch: 0,
          observationCount: 3,
          negativeObservationCount: 0,
          lastMutationOutcome: 'not_attempted',
          recordedAt: '2026-08-09T12:00:00.000Z'
        }]
      })
    );
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
      groupMetadata: ReturnType<typeof vi.fn>;
    };
    socket.groupMetadata.mockImplementation(async (jid: string) => jid === 'child@g.us'
      ? {
          id: 'child@g.us',
          subject: 'Child',
          participants: [],
          linkedParent: 'other-community@g.us'
        }
      : {
          id: 'community@g.us',
          subject: 'Community',
          isCommunity: true,
          participants: []
        });

    await expect(adapter.rearmNeverAttemptedCommunitySubgroupLink(
      'child@g.us',
      'community@g.us'
    ))
      .rejects.toMatchObject({ recoveryDisposition: 'operator_required' });
    expect(socket.query.mock.calls.filter(
      ([request]) => request.content?.[0]?.tag === 'links'
    )).toHaveLength(0);
    expect(readCommunityMutationLedger(authPath).entries).toEqual([
      expect.objectContaining({ state: 'operator_required', lastMutationOutcome: 'not_attempted' })
    ]);
  });

  it('never advances a verify-only link after the caller requests unlink', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      communityLinkGroup: ReturnType<typeof vi.fn>;
      communityUnlinkGroup: ReturnType<typeof vi.fn>;
    };
    socket.communityLinkGroup = vi.fn(async () => undefined);
    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .rejects.toMatchObject({ recoveryDisposition: 'verify_only' });
    expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1);

    await expect(adapter.unlinkCommunityGroup('child@g.us', 'community@g.us'))
      .resolves.toBeUndefined();
    expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1);
    expect(socket.communityUnlinkGroup).not.toHaveBeenCalled();
    expect(readCommunityMutationLedger(authPath).entries).toEqual([]);
  });

  it('never advances a verify-only unlink after the caller requests link', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      communityLinkGroup: ReturnType<typeof vi.fn>;
      communityUnlinkGroup: ReturnType<typeof vi.fn>;
    };
    await adapter.linkCommunityGroup('child@g.us', 'community@g.us');
    socket.communityUnlinkGroup = vi.fn(async () => undefined);
    await expect(adapter.unlinkCommunityGroup('child@g.us', 'community@g.us'))
      .rejects.toMatchObject({ recoveryDisposition: 'verify_only' });
    expect(socket.communityUnlinkGroup).toHaveBeenCalledTimes(1);

    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .resolves.toBeUndefined();
    expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1);
    expect(socket.communityUnlinkGroup).toHaveBeenCalledTimes(1);
    expect(readCommunityMutationLedger(authPath).entries).toEqual([]);
  });

  it('drops the durable mutation ledger and its cache when registered auth is missing', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({ registered: true }));
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [
        [{ connection: 'open' }],
        [{ connection: 'open' }]
      ]
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const firstSocket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    firstSocket.communityLinkGroup = vi.fn(async () => undefined);
    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .rejects.toMatchObject({ recoveryDisposition: 'verify_only' });
    expect(existsSync(path.join(authPath, 'community-mutation-ledger.json'))).toBe(true);

    await adapter.stop();
    unlinkSync(path.join(authPath, 'creds.json'));
    await adapter.prepareLink();
    expect(existsSync(path.join(authPath, 'community-mutation-ledger.json'))).toBe(false);

    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({ registered: true }));
    await adapter.start({});
    const secondSocket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[1]?.value as {
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .resolves.toBeUndefined();
    expect(secondSocket.communityLinkGroup).toHaveBeenCalledTimes(1);
  });

  it('clears account-scoped identity and metadata caches when auth is replaced', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({ registered: true }));
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [
        [{ connection: 'open' }],
        [{ connection: 'open' }]
      ]
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const firstSocket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      ev: { emit(event: string, value: unknown): void };
    };
    firstSocket.ev.emit('contacts.upsert', [{
      id: '351922222222@s.whatsapp.net',
      name: 'Old account contact'
    }]);
    firstSocket.ev.emit('groups.upsert', [{
      id: 'old-group@g.us',
      subject: 'Old account group',
      participants: [{ id: '351111111111@s.whatsapp.net', admin: 'admin' }]
    }]);
    await expect(adapter.getKnownContacts()).resolves.toHaveLength(1);
    await expect(adapter.getGroupCapabilities('old-group@g.us')).resolves.toMatchObject({
      botIsAdmin: true
    });

    await adapter.prepareLink();
    await expect(adapter.getKnownContacts()).resolves.toEqual([]);
    await expect(adapter.getTransportStatus()).resolves.not.toMatchObject({
      components: [expect.objectContaining({ userWid: expect.any(String) })]
    });

    await adapter.start({});
    const secondSocket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[1]?.value as {
      groupMetadata: ReturnType<typeof vi.fn>;
    };
    secondSocket.groupMetadata.mockResolvedValue({
      id: 'old-group@g.us',
      subject: 'Different account view',
      participants: [{ id: '351999999999@s.whatsapp.net', admin: 'admin' }]
    });
    await expect(adapter.getGroupCapabilities('old-group@g.us')).resolves.toMatchObject({
      botIsMember: false,
      botIsAdmin: false
    });
    expect(secondSocket.groupMetadata).toHaveBeenCalledWith('old-group@g.us');
  });

  it('requires the parent community list for link success and rejects an explicit different parent', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      groupMetadata: ReturnType<typeof vi.fn>;
      communityFetchLinkedGroups: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    socket.communityFetchLinkedGroups.mockResolvedValueOnce({
      linkedGroups: [{ id: 'child@g.us', subject: 'Child' }]
    });
    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .resolves.toBeUndefined();
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();

    socket.groupMetadata.mockResolvedValueOnce({
      id: 'child-one-sided@g.us',
      subject: 'Child one-sided',
      participants: [{ id: '351111111111@s.whatsapp.net', admin: 'admin' }],
      linkedParent: 'community@g.us'
    });
    socket.communityFetchLinkedGroups.mockResolvedValueOnce({ linkedGroups: [] });
    await expect(adapter.linkCommunityGroup('child-one-sided@g.us', 'community@g.us'))
      .rejects.toMatchObject({
        recoveryDisposition: 'verify_only',
        mutationDisposition: 'not_attempted'
      });
    await expect(adapter.linkCommunityGroup('child-one-sided@g.us', 'community@g.us'))
      .rejects.toMatchObject({
        recoveryDisposition: 'verify_only',
        mutationDisposition: 'not_attempted'
      });
    await expect(adapter.linkCommunityGroup('child-one-sided@g.us', 'community@g.us'))
      .rejects.toMatchObject({
        recoveryDisposition: 'operator_required',
        mutationDisposition: 'not_attempted'
      });
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();

    socket.groupMetadata.mockResolvedValueOnce({
      id: 'child-2@g.us',
      subject: 'Child 2',
      participants: [{ id: '351111111111@s.whatsapp.net', admin: 'admin' }],
      linkedParent: 'other-community@g.us'
    });
    socket.communityFetchLinkedGroups.mockResolvedValueOnce({
      linkedGroups: [{ id: 'child-2@g.us', subject: 'Child 2' }]
    });
    await expect(adapter.linkCommunityGroup('child-2@g.us', 'community@g.us'))
      .rejects.toMatchObject({
        recoveryDisposition: 'operator_required',
        attempts: [{
          childParentCommunityJid: 'other-community@g.us',
          parentListsChild: true
        }]
      });
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
  });

  it('owns community suggestion enumeration and idempotent rejection readback', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      query: ReturnType<typeof vi.fn>;
    };
    socket.query = vi.fn(async (request: { attrs: { id: string } }) => ({
      tag: 'iq',
      attrs: { id: request.attrs.id, type: 'result' },
      content: [{
        tag: 'result',
        attrs: {},
        content: Buffer.from(JSON.stringify({
          data: {
            xwa2_group_query_by_id: {
              __typename: 'XWA2CommunityGroup',
              id: 'community@g.us',
              sub_group_suggestions: { edges: [] }
            }
          }
        }))
      }]
    }));

    await expect(adapter.listCommunityGroupSuggestions('community@g.us', 'joined@g.us')).resolves.toEqual([]);
    await expect(adapter.rejectCommunityGroupSuggestion({
      communityJid: 'community@g.us',
      childGroupJid: 'child@g.us',
      creatorJid: 'creator@lid'
    }, 'joined@g.us')).resolves.toEqual({ status: 'already-absent' });

    expect(socket.query).toHaveBeenCalledTimes(2);
    expect(socket.query.mock.calls.every(([request]) => request.attrs.xmlns === 'w:mex')).toBe(true);
  });

  it('waits for a registered lazy socket to become ready before linking once', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
      me: { id: '351111111111@s.whatsapp.net' },
      registered: true
    }));
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [{ connection: 'connecting' }]
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      communityLinkGroup: ReturnType<typeof vi.fn>;
      ev: { emit: (event: string, value: unknown) => void };
    };
    const linking = adapter.linkCommunityGroup('child@g.us', 'community@g.us');
    await Promise.resolve();
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();

    socket.ev.emit('connection.update', { connection: 'open' });
    await expect(linking).resolves.toBeUndefined();
    expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1);
    expect(socket.communityLinkGroup).toHaveBeenCalledWith('child@g.us', 'community@g.us');
  });

  it('ignores late readiness updates from a replaced socket generation', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
      me: { id: '351111111111@s.whatsapp.net' },
      registered: true
    }));
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [
        [{ connection: 'connecting' }],
        [{ connection: 'connecting' }]
      ]
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const firstSocket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      ev: { emit: (event: string, value: unknown) => void };
    };
    await adapter.stop();
    await adapter.start({});
    const secondSocket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[1]?.value as {
      communityLinkGroup: ReturnType<typeof vi.fn>;
      ev: { emit: (event: string, value: unknown) => void };
    };
    const linking = adapter.linkCommunityGroup('child@g.us', 'community@g.us');
    await Promise.resolve();
    firstSocket.ev.emit('connection.update', { connection: 'open' });
    await Promise.resolve();
    expect(secondSocket.communityLinkGroup).not.toHaveBeenCalled();

    secondSocket.ev.emit('connection.update', { connection: 'open' });
    await expect(linking).resolves.toBeUndefined();
    expect(secondSocket.communityLinkGroup).toHaveBeenCalledTimes(1);

    firstSocket.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: { error: new Error('late old-socket close') }
    });
    await expect(adapter.linkCommunityGroup('child-2@g.us', 'community@g.us')).resolves.toBeUndefined();
    expect(secondSocket.communityLinkGroup).toHaveBeenCalledTimes(2);
    await expect(adapter.getTransportStatus()).resolves.toMatchObject({
      components: [expect.objectContaining({ providerId: 'baileys', ready: true })]
    });
  });

  it('clears unregistered auth state before requesting a fresh pairing code', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
      me: { id: '351111111111@s.whatsapp.net' },
      pairingCode: 'STALE',
      registered: false
    }));
    const seenAuthState: Array<{ exists: boolean; registered?: unknown }> = [];
    const baileys = fakeBaileysModule(seenAuthState);
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await expect(adapter.requestPairingCode('+351 912 345 678')).resolves.toMatchObject({
      code: 'ABCD1234',
      upstreamAccepted: true,
      acceptanceSource: 'baileys:socket.requestPairingCode'
    });

    expect(seenAuthState).toEqual([{ exists: false }]);
    expect(existsSync(authPath)).toBe(true);
  });

  it('clears registered Baileys auth when explicitly relinking a non-ready provider', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
      me: { id: '351111111111@s.whatsapp.net' },
      registered: true
    }));
    const seenAuthState: Array<{ exists: boolean; registered?: unknown }> = [];
    const baileys = fakeBaileysModule(seenAuthState);
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await expect(adapter.requestPairingCode('+351 912 345 678')).resolves.toMatchObject({
      code: 'ABCD1234',
      upstreamAccepted: true,
      acceptanceSource: 'baileys:socket.requestPairingCode'
    });

    expect(seenAuthState).toEqual([{ exists: false }]);
    const savedCreds = JSON.parse(readFileSync(path.join(authPath, 'creds.json'), 'utf8')) as Record<string, unknown>;
    expect(savedCreds.registered).not.toBe(true);
    expect(savedCreds).toMatchObject({ pairingCode: 'ABCD1234' });
  });

  it('clears registered Baileys auth before QR relinking', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
      me: { id: '351111111111@s.whatsapp.net' },
      registered: true
    }));
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => fakeBaileysModule([])
    });

    await adapter.prepareLink();

    expect(existsSync(authPath)).toBe(true);
    expect(existsSync(path.join(authPath, 'creds.json'))).toBe(false);
  });

  it('emits QR code matrices for operator-console rendering', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => fakeBaileysModule([])
    });
    const onQrCode = vi.fn();

    await adapter.start({ onQrCode });

    expect(onQrCode).toHaveBeenCalledWith(expect.objectContaining({
      value: 'qr-for-pairing',
      matrix: expect.arrayContaining([expect.any(String)])
    }));
  });

  it('starts Baileys with the latest WhatsApp Web version when available', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const fetchLatestWaWebVersion = vi.fn(async () => ({
      version: [2, 3000, 999999999] as [number, number, number],
      isLatest: true
    }));
    const baileys = fakeBaileysModule([], { fetchLatestWaWebVersion });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});

    expect(fetchLatestWaWebVersion).toHaveBeenCalledWith(expect.objectContaining({
      signal: expect.any(AbortSignal)
    }));
    expect((baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket).toHaveBeenCalledWith(expect.objectContaining({
      version: [2, 3000, 999999999]
    }));
  });

  it('starts Baileys with passkey pairing enabled and an optional signer', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const signPasskeyAssertion = vi.fn();
    const baileys = fakeBaileysModule([]);
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys,
      signPasskeyAssertion: signPasskeyAssertion as never
    });

    await adapter.start({});

    expect((baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket).toHaveBeenCalledWith(expect.objectContaining({
      experimentalPasskeyPairing: true,
      signPasskeyAssertion
    }));
  });

  it('reports passkey-required pairing when no signer is configured', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], {
      pairingUpdates: [
        {
          state: 'awaiting-passkey-verification',
          method: 'code',
          enabled: true,
          hasSigner: false
        },
        {
          state: 'failed',
          method: 'code',
          challengeType: 'passkey',
          error: new Error('passkey pairing requested but no signPasskeyAssertion callback is configured')
        }
      ]
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });
    const onPairingCodeError = vi.fn();

    await adapter.start({ onPairingCodeError });

    const status = await adapter.getTransportStatus();
    expect(status.components[0]).toMatchObject({
      providerId: 'baileys',
      message: 'Baileys passkey pairing failed: passkey pairing requested but no signPasskeyAssertion callback is configured'
    });
    expect(onPairingCodeError).toHaveBeenCalledWith(
      'Baileys passkey pairing failed: passkey pairing requested but no signPasskeyAssertion callback is configured'
    );
  });

  it.each([
    [408, 'Connection Lost'],
    [503, 'Service Unavailable'],
    [515, 'Stream Errored (restart required)']
  ])('restarts a registered Baileys socket after reconnectable status %s', async (statusCode, message) => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
      me: { id: '351111111111@s.whatsapp.net' },
      registered: true
    }));
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [
        [{
          connection: 'close',
          lastDisconnect: {
            error: Object.assign(new Error(message), {
              output: { statusCode }
            })
          }
        }],
        [{ connection: 'open' }]
      ]
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });
    const onDisconnected = vi.fn();
    const onReady = vi.fn();

    await adapter.start({ onDisconnected, onReady });
    await waitUntil(() => onReady.mock.calls.length > 0);

    expect((baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket).toHaveBeenCalledTimes(2);
    expect(onDisconnected).toHaveBeenCalledWith(
      `Baileys reconnecting after transient disconnect (${statusCode}): ${message}`
    );
    expect(onReady).toHaveBeenCalledWith('351111111111@s.whatsapp.net');
  });

  it('completes a QR login: restarts after 515 once the scan stored the account, although creds are not registered yet', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({ me: { id: '351111111111@s.whatsapp.net' } }));
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [
        [{ connection: 'close', lastDisconnect: { error: Object.assign(new Error('Stream Errored (restart required)'), { output: { statusCode: 515 } }) } }],
        [{ connection: 'open' }]
      ]
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, { authPath, importBaileys: async () => baileys });
    const onReady = vi.fn();
    await adapter.start({ onReady });
    await waitUntil(() => onReady.mock.calls.length > 0);
    expect((baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket).toHaveBeenCalledTimes(2);
  });

  it('does not restart an unregistered socket without a stored account, nor on other codes', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({ me: { id: '351111111111@s.whatsapp.net' } }));
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [
        [{ connection: 'close', lastDisconnect: { error: Object.assign(new Error('Connection Lost'), { output: { statusCode: 408 } }) } }]
      ]
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, { authPath, importBaileys: async () => baileys });
    const onDisconnected = vi.fn();
    await adapter.start({ onDisconnected });
    await waitUntil(() => onDisconnected.mock.calls.length > 0);
    expect((baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket).toHaveBeenCalledTimes(1);
  });

  it('refreshes the WhatsApp Web version and resumes one pending subgroup mutation after status 405', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
      me: { id: '351111111111@s.whatsapp.net' },
      registered: true
    }));
    const fetchLatestWaWebVersion = vi.fn()
      .mockResolvedValueOnce({ version: [2, 3000, 1], isLatest: true })
      .mockResolvedValueOnce({ version: [2, 3000, 2], isLatest: true });
    const baileys = fakeBaileysModule([], {
      fetchLatestWaWebVersion,
      connectionUpdates: [
        [{ connection: 'connecting' }],
        [{ connection: 'open' }]
      ]
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const makeWASocket = (baileys as {
      makeWASocket: ReturnType<typeof vi.fn>;
    }).makeWASocket;
    const firstSocket = makeWASocket.mock.results[0]?.value as {
      ev: { emit: (event: string, value: unknown) => void };
    };
    const linking = adapter.linkCommunityGroup('child@g.us', 'community@g.us');
    await Promise.resolve();

    firstSocket.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: {
        error: Object.assign(new Error('Connection Failure'), {
          output: { statusCode: 405 }
        })
      }
    });

    await expect(linking).resolves.toBeUndefined();
    expect(fetchLatestWaWebVersion).toHaveBeenCalledTimes(2);
    expect(makeWASocket).toHaveBeenCalledTimes(2);
    expect(makeWASocket.mock.calls[0]?.[0]).toMatchObject({ version: [2, 3000, 1] });
    expect(makeWASocket.mock.calls[1]?.[0]).toMatchObject({ version: [2, 3000, 2] });
    const replacementSocket = makeWASocket.mock.results[1]?.value as {
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    expect(replacementSocket.communityLinkGroup).toHaveBeenCalledTimes(1);
    expect(replacementSocket.communityLinkGroup).toHaveBeenCalledWith(
      'child@g.us',
      'community@g.us'
    );
  });

  it('keeps pending community operations alive across a reconnectable socket close', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
      me: { id: '351111111111@s.whatsapp.net' },
      registered: true
    }));
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [
        [{ connection: 'connecting' }],
        []
      ]
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const firstSocket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      ev: { emit: (event: string, value: unknown) => void };
    };
    const firstLink = adapter.linkCommunityGroup('child-1@g.us', 'community@g.us');
    const secondLink = adapter.linkCommunityGroup('child-2@g.us', 'community@g.us');
    await Promise.resolve();

    firstSocket.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: {
        error: Object.assign(new Error('Connection Terminated'), {
          output: { statusCode: 428 }
        })
      }
    });
    await expect(adapter.getTransportStatus()).resolves.toMatchObject({
      components: [expect.objectContaining({
        providerId: 'baileys',
        ready: false,
        state: 'starting',
        message: 'Baileys reconnecting after transient disconnect (428): Connection Terminated'
      })]
    });
    await waitUntil(() => (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.calls.length === 2);
    const replacementSocket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[1]?.value as {
      communityLinkGroup: ReturnType<typeof vi.fn>;
      ev: { emit: (event: string, value: unknown) => void };
    };
    replacementSocket.ev.emit('connection.update', { connection: 'open' });

    await expect(Promise.all([firstLink, secondLink])).resolves.toEqual([undefined, undefined]);
    expect((baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket).toHaveBeenCalledTimes(2);
    expect(replacementSocket.communityLinkGroup).toHaveBeenCalledTimes(2);
    expect(replacementSocket.communityLinkGroup).toHaveBeenNthCalledWith(1, 'child-1@g.us', 'community@g.us');
    expect(replacementSocket.communityLinkGroup).toHaveBeenNthCalledWith(2, 'child-2@g.us', 'community@g.us');
  });

  it('recovers again when a replacement socket closes before construction settles', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
      me: { id: '351111111111@s.whatsapp.net' },
      registered: true
    }));
    const reconnectableClose = {
      connection: 'close',
      lastDisconnect: {
        error: Object.assign(new Error('Connection Terminated'), {
          output: { statusCode: 428 }
        })
      }
    };
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [
        [{ connection: 'connecting' }],
        [reconnectableClose],
        [{ connection: 'open' }]
      ]
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const firstSocket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      ev: { emit: (event: string, value: unknown) => void };
    };
    const linking = adapter.linkCommunityGroup('child@g.us', 'community@g.us');
    firstSocket.ev.emit('connection.update', reconnectableClose);

    await waitUntil(() => (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.calls.length === 3, 1_500);
    await expect(linking).resolves.toBeUndefined();
    const finalSocket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[2]?.value as {
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    expect(finalSocket.communityLinkGroup).toHaveBeenCalledWith('child@g.us', 'community@g.us');
  });

  it('recovers a registered socket that remains connecting without an open or close event', async () => {
    vi.useFakeTimers();
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    try {
      writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
        me: { id: '351111111111@s.whatsapp.net' },
        registered: true
      }));
      const baileys = fakeBaileysModule([], {
        connectionUpdates: [
          [{ connection: 'connecting' }],
          [{ connection: 'open' }]
        ]
      });
      const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
        authPath,
        importBaileys: async () => baileys
      });

      await adapter.start({});
      const sourceSocket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
        end: ReturnType<typeof vi.fn>;
        ev: { emit: (event: string, value: unknown) => void };
      };
      sourceSocket.end.mockImplementation(async () => {
        sourceSocket.ev.emit('connection.update', {
          connection: 'close',
          lastDisconnect: {
            error: Object.assign(new Error('Connection Replaced'), {
              output: { statusCode: 440 }
            })
          }
        });
      });
      const linking = adapter.linkCommunityGroup('child@g.us', 'community@g.us');
      await vi.advanceTimersByTimeAsync(10_250);

      await expect(linking).resolves.toBeUndefined();
      expect((baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket).toHaveBeenCalledTimes(2);
      expect(sourceSocket.end).toHaveBeenCalledTimes(1);
      expect(sourceSocket.end.mock.invocationCallOrder[0]).toBeLessThan(
        (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.invocationCallOrder[1]!
      );
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not reconnect terminal Baileys session failures', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
      me: { id: '351111111111@s.whatsapp.net' },
      registered: true
    }));
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [{ connection: 'connecting' }]
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      ev: { emit: (event: string, value: unknown) => void };
    };
    const linking = adapter.linkCommunityGroup('child@g.us', 'community@g.us');
    await Promise.resolve();
    socket.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: {
        error: Object.assign(new Error('Logged Out'), {
          output: { statusCode: 401 }
        })
      }
    });

    await expect(linking).rejects.toMatchObject({
      name: 'TransportProviderUnavailableError',
      providerId: 'baileys',
      message: 'Baileys connection cannot recover without operator action (401): Logged Out'
    });
    await expect(adapter.getTransportStatus()).resolves.toMatchObject({
      components: [expect.objectContaining({ state: 'unavailable' })]
    });
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket).toHaveBeenCalledTimes(1);
  });

  it('latches a terminal disconnect and cancels an already scheduled transient recovery', async () => {
    vi.useFakeTimers();
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    try {
      writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
        me: { id: '351111111111@s.whatsapp.net' },
        registered: true
      }));
      const baileys = fakeBaileysModule([], {
        connectionUpdates: [{ connection: 'connecting' }]
      });
      const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
        authPath,
        importBaileys: async () => baileys
      });

      await adapter.start({});
      const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
        ev: { emit: (event: string, value: unknown) => void };
      };
      socket.ev.emit('connection.update', {
        connection: 'close',
        lastDisconnect: {
          error: Object.assign(new Error('Connection Terminated'), {
            output: { statusCode: 428 }
          })
        }
      });
      socket.ev.emit('connection.update', {
        connection: 'close',
        lastDisconnect: {
          error: Object.assign(new Error('Logged Out'), {
            output: { statusCode: 401 }
          })
        }
      });
      socket.ev.emit('connection.update', { connection: 'connecting' });
      socket.ev.emit('connection.update', { connection: 'open' });
      await vi.advanceTimersByTimeAsync(1_000);

      expect((baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket).toHaveBeenCalledTimes(1);
      await expect(adapter.getTransportStatus()).resolves.toMatchObject({
        components: [expect.objectContaining({
          ready: false,
          state: 'unavailable',
          message: 'Baileys connection cannot recover without operator action (401): Logged Out'
        })]
      });
    } finally {
      vi.useRealTimers();
    }
  });

  it('does not revive a replacement that becomes terminal while its construction is in flight', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
      me: { id: '351111111111@s.whatsapp.net' },
      registered: true
    }));
    const reconnectableClose = {
      connection: 'close',
      lastDisconnect: {
        error: Object.assign(new Error('Connection Terminated'), {
          output: { statusCode: 428 }
        })
      }
    };
    const terminalClose = {
      connection: 'close',
      lastDisconnect: {
        error: Object.assign(new Error('Logged Out'), {
          output: { statusCode: 401 }
        })
      }
    };
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [
        [{ connection: 'connecting' }],
        [reconnectableClose, terminalClose, { connection: 'open' }]
      ]
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const sourceSocket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      ev: { emit: (event: string, value: unknown) => void };
    };
    sourceSocket.ev.emit('connection.update', reconnectableClose);
    await waitUntil(() => (
      baileys as { makeWASocket: ReturnType<typeof vi.fn> }
    ).makeWASocket.mock.calls.length === 2);
    await new Promise((resolve) => setTimeout(resolve, 300));

    expect((baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket).toHaveBeenCalledTimes(2);
    await expect(adapter.getTransportStatus()).resolves.toMatchObject({
      components: [expect.objectContaining({
        ready: false,
        state: 'unavailable',
        message: 'Baileys connection cannot recover without operator action (401): Logged Out'
      })]
    });
  });

  it('does not guess that an unknown disconnect status is transient', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
      me: { id: '351111111111@s.whatsapp.net' },
      registered: true
    }));
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [{ connection: 'connecting' }]
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      ev: { emit: (event: string, value: unknown) => void };
    };
    const linking = adapter.linkCommunityGroup('child@g.us', 'community@g.us');
    socket.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: {
        error: Object.assign(new Error('Future disconnect'), {
          output: { statusCode: 599 }
        })
      }
    });

    await expect(linking).rejects.toThrow(
      'Baileys automatic recovery is disabled for an unclassified disconnect (599): Future disconnect'
    );
    await new Promise((resolve) => setTimeout(resolve, 10));
    expect((baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket).toHaveBeenCalledTimes(1);
  });

  it('cancels scheduled socket recovery when the feature provider stops', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
      me: { id: '351111111111@s.whatsapp.net' },
      registered: true
    }));
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [{ connection: 'open' }]
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      ev: { emit: (event: string, value: unknown) => void };
    };
    socket.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: {
        error: Object.assign(new Error('Connection Terminated'), {
          output: { statusCode: 428 }
        })
      }
    });
    await adapter.stop();
    await new Promise((resolve) => setTimeout(resolve, 10));

    expect((baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket).toHaveBeenCalledTimes(1);
  });

  it('waits for in-flight socket construction before completing stop and starting a new lifecycle', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
      me: { id: '351111111111@s.whatsapp.net' },
      registered: true
    }));
    let releaseReconnect!: () => void;
    const reconnectGate = new Promise<void>((resolve) => {
      releaseReconnect = resolve;
    });
    const baileys = fakeBaileysModule([], {
      authStateGates: [undefined, reconnectGate, undefined],
      connectionUpdates: [
        [{ connection: 'open' }],
        [{ connection: 'open' }]
      ]
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      ev: { emit: (event: string, value: unknown) => void };
    };
    socket.ev.emit('connection.update', {
      connection: 'close',
      lastDisconnect: {
        error: Object.assign(new Error('Connection Terminated'), {
          output: { statusCode: 428 }
        })
      }
    });
    await waitUntil(() => (
      baileys as { useMultiFileAuthState: ReturnType<typeof vi.fn> }
    ).useMultiFileAuthState.mock.calls.length === 2);

    let stopped = false;
    const stopping = adapter.stop().then(() => {
      stopped = true;
    });
    await Promise.resolve();
    expect(stopped).toBe(false);
    releaseReconnect();
    await stopping;

    await adapter.start({});
    expect((baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket).toHaveBeenCalledTimes(2);
    await expect(adapter.getTransportStatus()).resolves.toMatchObject({
      components: [expect.objectContaining({ ready: true, state: 'ready' })]
    });
  });

  it('reports the current push name from the open Baileys socket user', async () => {
    const profileName = 'Test socket profile';
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [{ connection: 'open' }],
      socketUser: { id: '351111111111:1@s.whatsapp.net', notify: profileName, name: 'Saved Bot' }
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });
    const onReady = vi.fn();

    await adapter.start({ onReady });
    await waitUntil(() => onReady.mock.calls.length > 0);

    expect(onReady).toHaveBeenCalledWith('351111111111@s.whatsapp.net', { displayName: profileName });
  });

  it('falls back to the Baileys auth credentials contact name', async () => {
    const profileName = 'Test credentials profile';
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
      me: { id: '351111111111@s.whatsapp.net', notify: profileName, name: 'Saved Creds' },
      registered: true
    }));
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [{ connection: 'open' }],
      socketUser: { id: '351111111111:1@s.whatsapp.net' }
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });
    const onReady = vi.fn();

    await adapter.start({ onReady });
    await waitUntil(() => onReady.mock.calls.length > 0);

    expect(onReady).toHaveBeenCalledWith('351111111111@s.whatsapp.net', { displayName: profileName });
  });

  it('clears registered auth before relinking a connected but non-ready provider', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
      me: { id: '351111111111@s.whatsapp.net' },
      registered: true
    }));
    const seenAuthState: Array<{ exists: boolean; registered?: unknown }> = [];
    const baileys = fakeBaileysModule(seenAuthState, {
      connectionUpdates: [
        { connection: 'connecting' },
        { qr: 'qr-for-pairing' }
      ]
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });
    await adapter.start({});

    await expect(adapter.requestPairingCode('+351 912 345 678')).resolves.toMatchObject({
      code: 'ABCD1234',
      upstreamAccepted: true,
      acceptanceSource: 'baileys:socket.requestPairingCode'
    });

    expect(seenAuthState).toEqual([
      { exists: true, registered: true },
      { exists: false }
    ]);
    const savedCreds = JSON.parse(readFileSync(path.join(authPath, 'creds.json'), 'utf8')) as Record<string, unknown>;
    expect(savedCreds.registered).not.toBe(true);
    expect(savedCreds).toMatchObject({ pairingCode: 'ABCD1234' });
  });

  it('does not return a locally persisted code after a Baileys connection-closed error', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const seenAuthState: Array<{ exists: boolean; registered?: unknown }> = [];
    const baileys = fakeBaileysModule(seenAuthState, {
      async requestPairingCode() {
        writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
          pairingCode: 'WXYZ1234',
          registered: false
        }));
        throw new Error('Connection Closed');
      }
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });
    const onPairingCode = vi.fn();
    await adapter.start({ onPairingCode });

    await expect(adapter.requestPairingCode('+351 912 345 678')).rejects.toThrow(
      'Baileys connection closed before WhatsApp accepted the pairing code'
    );

    expect(onPairingCode).not.toHaveBeenCalled();
    expect(existsSync(path.join(authPath, 'creds.json'))).toBe(false);
  });

  it('rejects a Baileys pairing code when WhatsApp does not return a pairing reference', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], {
      async requestPairingCode() {
        throw new Error('WhatsApp did not acknowledge the pairing-code request with a pairing reference');
      }
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });
    const onPairingCode = vi.fn();
    await adapter.start({ onPairingCode });

    await expect(adapter.requestPairingCode('+351 912 345 678')).rejects.toThrow(
      'pairing reference'
    );

    expect(onPairingCode).not.toHaveBeenCalled();
  });

  it('asks WhatsApp to show a push notification for Baileys pairing by default', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const requestPairingCode = vi.fn(async () => 'ABCD1234');
    const baileys = fakeBaileysModule([], { requestPairingCode });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.requestPairingCode('+351 912 345 678');

    expect(requestPairingCode).toHaveBeenCalledWith(
      '351912345678',
      {
        showNotification: true,
        timeoutMs: 30000
      },
      expect.any(Object)
    );
  });

  it('uses Baileys community-specific mutations for community settings', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as Record<string, unknown>;
    socket.communityLeave = vi.fn(async () => undefined);
    socket.communityMemberAddMode = vi.fn(async () => undefined);
    socket.communitySettingUpdate = vi.fn(async () => undefined);

    await adapter.deactivateCommunity('community@g.us');
    await adapter.setCommunityMemberAddEveryoneAllowed('community@g.us', true);
    await adapter.setCommunityGroupCreateEveryoneAllowed('community@g.us', false);

    expect(socket.communityLeave).toHaveBeenCalledWith('community@g.us');
    expect(socket.communityMemberAddMode).toHaveBeenCalledWith('community@g.us', 'all_member_add');
    expect(socket.communitySettingUpdate).toHaveBeenCalledWith('community@g.us', 'not_allow_non_admin_sub_group_creation');
  });

  it('matches the bot LID device JID when resolving group capabilities', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [{ connection: 'open' }],
      socketUser: {
        id: '351111111111:35@s.whatsapp.net',
        lid: '219606660714619:35@lid'
      },
      groupMetadata: {
        id: '120363409724432311@g.us',
        subject: 'Test group 1',
        participants: [
          { id: '219606660714619@lid', admin: 'admin' },
          { id: '118000720031768@lid' }
        ]
      }
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});

    await expect(adapter.getGroupCapabilities('120363409724432311@g.us')).resolves.toMatchObject({
      botIsMember: true,
      botIsAdmin: true,
      canDeleteMessages: true
    });
  });

  it('returns WIDs, not display names, as contact aliases', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      ev: { emit: (event: string, value: unknown) => void };
    };
    socket.ev.emit('contacts.upsert', [{ id: '351222222222@s.whatsapp.net', name: 'Alice Example' }]);

    await expect(adapter.getContactAliases('351222222222@c.us')).resolves.toEqual(['351222222222@c.us']);
  });

  it('emits only live notify upserts as content observations', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([]);
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });
    const onMessage = vi.fn();

    await adapter.start({ onMessage });
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      ev: { emit: (event: string, value: unknown) => void };
    };
    socket.ev.emit('messages.upsert', {
      type: 'notify',
      messages: [baileysTextMessage('live-1')]
    });
    await waitUntil(() => onMessage.mock.calls.length === 1);

    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({
      sourceEventId: 'false_group@g.us_live-1_member@s.whatsapp.net',
      kind: 'content'
    }));
  });

  it.each([
    ['append history', { type: 'append', messages: [baileysTextMessage('history-1')] }],
    ['requested replacement', { type: 'notify', requestId: 'placeholder-request-1', messages: [baileysTextMessage('replacement-1')] }]
  ])('emits %s upserts as archive-only updates', async (_label, event) => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([]);
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });
    const onMessage = vi.fn();

    await adapter.start({ onMessage });
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      ev: { emit: (eventName: string, value: unknown) => void };
    };
    socket.ev.emit('messages.upsert', event);
    await waitUntil(() => onMessage.mock.calls.length === 1);

    expect(onMessage).toHaveBeenCalledWith(expect.objectContaining({ kind: 'update' }));
    expect(onMessage.mock.calls.some(([observation]) => observation.kind === 'content')).toBe(false);
  });

  it('stores bulk history without emitting a claimable message observation', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([]);
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });
    const onMessage = vi.fn();

    await adapter.start({ onMessage });
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      ev: { emit: (event: string, value: unknown) => void };
    };
    socket.ev.emit('messaging-history.set', {
      contacts: [],
      messages: [baileysTextMessage('bulk-history-1')]
    });

    expect(onMessage).not.toHaveBeenCalled();
  });
});

function baileysTextMessage(id: string) {
  return {
    key: {
      id,
      remoteJid: 'group@g.us',
      participant: 'member@s.whatsapp.net',
      fromMe: false
    },
    messageTimestamp: 1_725_000_000,
    message: { conversation: '/pin' }
  };
}

function readCommunityMutationLedger(authPath: string): {
  version: number;
  entries: Array<Record<string, unknown>>;
} {
  return JSON.parse(readFileSync(
    path.join(authPath, 'community-mutation-ledger.json'),
    'utf8'
  )) as {
    version: number;
    entries: Array<Record<string, unknown>>;
  };
}

function baileysIqRejection(code: number, message: string): Error {
  return Object.assign(new Error(message), {
    isBoom: true,
    data: code,
    output: {
      statusCode: 500,
      payload: {
        statusCode: 500,
        error: 'Internal Server Error',
        message: 'An internal server error occurred'
      },
      headers: {}
    }
  });
}

function fakeBaileysModule(
  seenAuthState: Array<{ exists: boolean; registered?: unknown }>,
  options: {
    connectionUpdates?: unknown[] | unknown[][] | undefined;
    authStateGates?: Array<Promise<void> | undefined> | undefined;
    pairingUpdates?: unknown[] | undefined;
    requestPairingCode?: (phoneNumber: string, requestOptions: unknown, creds: Record<string, unknown>) => Promise<string>;
    fetchLatestWaWebVersion?: () => Promise<{ version: [number, number, number]; isLatest: boolean; error?: unknown }>;
    socketUser?: Record<string, unknown> | undefined;
    groupMetadata?: Record<string, unknown> | undefined;
    candidateCreatorResponse?: {
      jid?: string | undefined;
      lid?: string | undefined;
      phoneNumber?: string | undefined;
      errorCode?: number | undefined;
      addRequest?: { code: string; expiration: string } | undefined;
    } | undefined;
    participantUpdateStatus?: string | undefined;
    participantUpdateResults?: Array<{ status?: string | number | undefined }> | undefined;
    participantUpdateError?: unknown;
    groupCreateError?: unknown;
  } = {}
) {
  const connectionUpdates = options.connectionUpdates ?? [{ qr: 'qr-for-pairing' }];
  let socketStartCount = 0;
  let authReadCount = 0;
  return {
    Browsers: {
      ubuntu: vi.fn(() => ['Ubuntu', 'Chrome', '110'])
    },
    Curve: {
      generateKeyPair: vi.fn(() => ({
        public: Buffer.alloc(32, 1),
        private: Buffer.alloc(32, 2)
      }))
    },
    useMultiFileAuthState: vi.fn(async (authPath: string) => {
      await options.authStateGates?.[authReadCount++];
      mkdirSync(authPath, { recursive: true });
      const credsPath = path.join(authPath, 'creds.json');
      let creds: Record<string, unknown>;
      if (existsSync(credsPath)) {
        creds = JSON.parse(readFileSync(credsPath, 'utf8')) as Record<string, unknown>;
        seenAuthState.push({ exists: true, registered: creds.registered });
      } else {
        creds = {};
        seenAuthState.push({ exists: false });
      }
      const state = {
        creds: {
          noiseKey: { public: Buffer.from('noise-key') },
          pairingEphemeralKeyPair: { public: Buffer.from('ephemeral-key') },
          ...creds
        },
        keys: {
          get: vi.fn(async () => ({})),
          set: vi.fn(async () => undefined)
        }
      };
      return {
        state,
        saveCreds: vi.fn(async () => {
          writeFileSync(credsPath, JSON.stringify(state.creds));
        })
      };
    }),
    makeWASocket: vi.fn((config: { auth: { creds: Record<string, unknown> } }) => {
      const updates = connectionUpdatesForStart(connectionUpdates, socketStartCount++);
      const listeners = new Map<string, Array<(value: unknown) => void>>();
      const linkedParents = new Map<string, string>();
      const createdGroups = new Map<string, Record<string, unknown>>();
      let createdGroupCount = 0;
      const botJid = '351111111111@s.whatsapp.net';
      const emit = vi.fn((event: string, value: unknown) => {
        for (const listener of listeners.get(event) ?? []) {
          listener(value);
        }
      });
      const socket: Record<string, unknown> = {};
      Object.assign(socket, {
        authState: config.auth,
        user: options.socketUser ?? { id: '351111111111:1@s.whatsapp.net' },
        ev: {
          on: vi.fn((event: string, listener: (value: unknown) => void) => {
            listeners.set(event, [...(listeners.get(event) ?? []), listener]);
            if (event === 'connection.update') {
              for (const update of updates) {
                listener(update);
              }
            } else if (event === 'pairing.update') {
              for (const update of options.pairingUpdates ?? []) {
                listener(update);
              }
            }
          }),
          emit
        },
        end: vi.fn(async () => undefined),
        logout: vi.fn(async () => undefined),
        waitForSocketOpen: vi.fn(async () => undefined),
        generateMessageTag: vi.fn(() => `tag-${Date.now()}-${Math.random()}`),
        groupCreate: vi.fn(async (subject: string, participants: string[]) => {
          if (options.groupCreateError !== undefined) {
            throw options.groupCreateError;
          }
          const created = {
            id: `created-${++createdGroupCount}@g.us`,
            subject,
            owner: botJid,
            participants: [
              { id: botJid, admin: 'superadmin' },
              ...participants.map((id) => ({ id }))
            ]
          };
          createdGroups.set(created.id, created);
          return created;
        }),
        communityCreateGroup: vi.fn(async () => {
          throw new Error('Direct community group creation must not be used.');
        }),
        groupMetadata: vi.fn(async (jid: string) => ({
          ...(createdGroups.get(jid) ?? options.groupMetadata ?? {
            id: jid,
            subject: jid === 'community@g.us' ? 'Community' : 'Group',
            owner: botJid,
            ...(jid === 'community@g.us' ? { isCommunity: true } : {}),
            participants: [{ id: botJid, admin: 'admin' }]
          }),
          ...(linkedParents.has(jid) ? { linkedParent: linkedParents.get(jid) } : {})
        })),
        communityLinkGroup: vi.fn(async (childGroupJid: string, parentCommunityJid: string) => {
          linkedParents.set(childGroupJid, parentCommunityJid);
        }),
        communityUnlinkGroup: vi.fn(async (childGroupJid: string) => {
          linkedParents.delete(childGroupJid);
        }),
        groupParticipantsUpdate: vi.fn(async () => {
          if (options.participantUpdateError !== undefined) {
            throw options.participantUpdateError;
          }
          return options.participantUpdateResults ?? [{ status: options.participantUpdateStatus ?? '200' }];
        }),
        groupRequestParticipantsUpdate: vi.fn(async () => {
          if (options.participantUpdateError !== undefined) {
            throw options.participantUpdateError;
          }
          return options.participantUpdateResults ?? [{ status: options.participantUpdateStatus ?? '200' }];
        }),
        communityFetchLinkedGroups: vi.fn(async (parentCommunityJid: string) => ({
          linkedGroups: [...linkedParents.entries()]
            .filter(([, parentJid]) => parentJid === parentCommunityJid)
            .map(([id]) => ({ id, subject: id }))
        })),
        query: vi.fn(async (request: {
          attrs?: Record<string, string>;
          content?: Array<{
            tag?: string;
            attrs?: Record<string, string>;
            content?: Array<{
              tag?: string;
              attrs?: Record<string, string>;
              content?: Array<{ tag?: string; attrs?: Record<string, string> }>;
            }>;
          }>;
        }) => {
          if (request.attrs?.xmlns !== 'w:g2') {
            return {
              tag: 'iq',
              attrs: { id: request.attrs?.id ?? 'unknown', type: 'result' }
            };
          }
          const operation = request.content?.[0];
          if (operation?.tag === 'create') {
            const subject = operation.attrs?.subject ?? '';
            const participantJids = (operation.content ?? [])
              .filter((participant) => participant.tag === 'participant')
              .map((participant) => participant.attrs?.jid ?? '')
              .filter(Boolean);
            const linkedParentJid = (operation.content ?? [])
              .find((child) => child.tag === 'linked_parent')
              ?.attrs?.jid;
            const created = {
              id: `12036340000000000${++createdGroupCount}@g.us`,
              subject,
              owner: botJid,
              participants: [
                { id: botJid, admin: 'superadmin' },
                ...participantJids.map((id) => ({ id }))
              ]
            };
            createdGroups.set(created.id, created);
            if (linkedParentJid) {
              linkedParents.set(created.id, linkedParentJid);
            }
            return {
              tag: 'iq',
              attrs: {
                id: request.attrs?.id ?? '',
                type: 'result',
                from: '@g.us'
              },
              content: [{
                tag: 'group',
                attrs: {
                  id: created.id.replace(/@g\.us$/, ''),
                  subject
                },
                content: [
                  { tag: 'participant', attrs: { jid: botJid, type: 'superadmin' } },
                  ...participantJids.map((jid) => ({
                    tag: 'participant',
                    attrs: {
                      jid: options.candidateCreatorResponse?.jid ?? jid,
                      ...(options.candidateCreatorResponse?.lid
                        ? { lid: options.candidateCreatorResponse.lid }
                        : {}),
                      ...(options.candidateCreatorResponse?.phoneNumber
                        ? { phone_number: options.candidateCreatorResponse.phoneNumber }
                        : {}),
                      ...(options.candidateCreatorResponse?.errorCode !== undefined
                        ? { error: String(options.candidateCreatorResponse.errorCode) }
                        : {})
                    },
                    ...(options.candidateCreatorResponse?.addRequest
                      ? {
                          content: [{
                            tag: 'add_request',
                            attrs: options.candidateCreatorResponse.addRequest
                          }]
                        }
                      : {})
                  }))
                ]
              }]
            };
          }
          if (operation?.tag === 'sub_groups') {
            const parentCommunityJid = request.attrs?.to ?? '';
            const result = await (socket.communityFetchLinkedGroups as (
              parentCommunityJid: string
            ) => Promise<{ linkedGroups: Array<{ id?: string; subject?: string }> }>)(
              parentCommunityJid
            );
            return {
              tag: 'iq',
              attrs: {
                id: request.attrs?.id ?? '',
                type: 'result',
                from: parentCommunityJid
              },
              content: [{
                tag: 'sub_groups',
                attrs: {},
                content: result.linkedGroups.map((group) => ({
                  tag: 'group',
                  attrs: {
                    id: String(group.id ?? '').replace(/@g\.us$/, ''),
                    subject: group.subject ?? ''
                  }
                }))
              }]
            };
          }
          if (operation?.tag === 'links') {
            const link = operation.content?.[0];
            const childJid = link?.content?.[0]?.attrs?.jid ?? '';
            const parentCommunityJid = request.attrs?.to ?? '';
            await (socket.communityLinkGroup as (
              childGroupJid: string,
              parentCommunityJid: string
            ) => Promise<void>)(childJid, parentCommunityJid);
            return {
              tag: 'iq',
              attrs: {
                id: request.attrs?.id ?? '',
                type: 'result',
                from: parentCommunityJid
              },
              content: [{
                tag: 'links',
                attrs: {},
                content: [{
                  tag: 'link',
                  attrs: { link_type: 'sub_group' },
                  content: [{ tag: 'group', attrs: { jid: childJid } }]
                }]
              }]
            };
          }
          if (operation?.tag === 'unlink') {
            const childJid = operation.content?.[0]?.attrs?.jid ?? '';
            const parentCommunityJid = request.attrs?.to ?? '';
            await (socket.communityUnlinkGroup as (
              childGroupJid: string,
              parentCommunityJid: string
            ) => Promise<void>)(childJid, parentCommunityJid);
            return {
              tag: 'iq',
              attrs: {
                id: request.attrs?.id ?? '',
                type: 'result',
                from: parentCommunityJid
              },
              content: [{
                tag: 'unlink',
                attrs: { unlink_type: 'sub_group' },
                content: [{ tag: 'group', attrs: { jid: childJid } }]
              }]
            };
          }
          if (operation?.tag === 'revoke') {
            const childGroupJid = request.attrs?.to ?? '';
            return {
              tag: 'iq',
              attrs: {
                id: request.attrs?.id ?? '',
                type: 'result',
                from: childGroupJid
              },
              content: [{
                tag: 'revoke',
                attrs: {},
                content: (operation.content ?? []).map((participant) => ({
                  tag: 'participant',
                  attrs: { jid: participant.attrs?.jid ?? '', error: '404' }
                }))
              }]
            };
          }
          return {
            tag: 'iq',
            attrs: {
              id: request.attrs?.id ?? '',
              type: 'result',
              from: request.attrs?.to ?? ''
            }
          };
        }),
        requestPairingCode: vi.fn(async (phoneNumber: string, requestOptions: unknown) => {
          const code = options.requestPairingCode
            ? await options.requestPairingCode(phoneNumber, requestOptions, config.auth.creds)
            : 'ABCD1234';
          config.auth.creds.pairingCode = code;
          emit('creds.update', config.auth.creds);
          return code;
        })
      });
      return socket;
    }),
    fetchLatestWaWebVersion: vi.fn(options.fetchLatestWaWebVersion ?? (async () => ({
      version: [2, 3000, 1035194821],
      isLatest: true
    }))),
    generateMessageIDV2: vi.fn(() => `create-key-${Date.now()}-${Math.random()}`),
    jidEncode: vi.fn((phoneNumber: string, server: string) => `${phoneNumber}@${server}`)
  } as never;
}

function connectionUpdatesForStart(connectionUpdates: unknown[] | unknown[][], startIndex: number): unknown[] {
  const first = connectionUpdates[0];
  return Array.isArray(first)
    ? (connectionUpdates as unknown[][])[startIndex] ?? []
    : connectionUpdates as unknown[];
}

async function waitUntil(check: () => boolean, timeoutMs = 500): Promise<void> {
  const start = Date.now();
  while (!check()) {
    if (Date.now() - start > timeoutMs) {
      throw new Error('Timed out waiting for condition.');
    }
    await new Promise((resolve) => setTimeout(resolve, 5));
  }
}
