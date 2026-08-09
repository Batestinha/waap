import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { BaileysAdapter } from '../../src/platform/transport/baileysAdapter';
import {
  TransportCommunitySubgroupCreationError,
  TransportCommunitySubgroupPreCreateError
} from '../../src/platform/transport/transportErrors';
import { OUTBOUND_DOCUMENT_MAX_BYTES } from '../../src/platform/transport/transportFileLoader';

describe('BaileysAdapter', () => {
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
    await expect(adapter.createCommunitySubgroup(
      'Launch Crew',
      ['351962326736@c.us'],
      'community@g.us'
    )).rejects.toThrow(
      'Baileys group participant 351962326736@c.us is not an authoritative PN JID.'
    );

    expect(importBaileys).not.toHaveBeenCalled();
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
    await expect(invoke(adapter, '351962326736@c.us')).rejects.toThrow(
      'Baileys group participant 351962326736@c.us is not an authoritative PN JID.'
    );

    expect(importBaileys).not.toHaveBeenCalled();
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

  it('classifies a definitive group-create rejection as retryable without a child checkpoint', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      groupCreate: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    const rejection = Object.assign(new Error('bad-request'), {
      isBoom: true,
      data: 400,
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
      data: 400,
      output: { statusCode: 500 }
    });
    socket.groupCreate.mockRejectedValueOnce(rejection);

    const failure = await adapter.createCommunitySubgroup(
      'Sesimbra',
      ['351900000001@s.whatsapp.net'],
      'community@g.us'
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
        statusCode: 400,
        serverError: 'bad-request'
      }
    });
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
  });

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
      groupCreate: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    socket.groupCreate.mockRejectedValueOnce(rejection);

    await expect(adapter.createCommunitySubgroup(
      'Sesimbra',
      ['351900000001@s.whatsapp.net'],
      'community@g.us'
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
      groupCreate: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
    };
    socket.groupCreate.mockRejectedValueOnce(new Error('Timed out waiting for group create response'));

    await expect(adapter.createCommunitySubgroup(
      'Sesimbra',
      ['351900000001@s.whatsapp.net'],
      'community@g.us'
    )).rejects.toMatchObject({
      stage: 'create_standalone',
      certainty: 'unknown',
      retryableWithoutCheckpoint: false,
      details: { phase: 'group_create' }
    });
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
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

  it('creates a normal group, links it, and verifies both states entirely through Baileys', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    await adapter.start({});
    const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
      groupCreate: ReturnType<typeof vi.fn>;
      communityCreateGroup: ReturnType<typeof vi.fn>;
      communityLinkGroup: ReturnType<typeof vi.fn>;
      groupMetadata: ReturnType<typeof vi.fn>;
      communityFetchLinkedGroups: ReturnType<typeof vi.fn>;
    };

    await expect(adapter.createCommunitySubgroup(
      'Launch Crew',
      ['351900000001@s.whatsapp.net'],
      'community@g.us'
    )).resolves.toEqual({
      chatId: 'created-1@g.us',
      title: 'Launch Crew',
      participants: {
        '351900000001@s.whatsapp.net': {
          isGroupCreator: false,
          isInviteV4Sent: false
        }
      },
      parentCommunityJid: 'community@g.us',
      linkVerified: true
    });

    expect(socket.groupCreate).toHaveBeenCalledWith('Launch Crew', ['351900000001@s.whatsapp.net']);
    expect(socket.communityCreateGroup).not.toHaveBeenCalled();
    expect(socket.communityLinkGroup).toHaveBeenCalledWith('created-1@g.us', 'community@g.us');
    expect(socket.groupCreate.mock.invocationCallOrder[0]).toBeLessThan(
      socket.communityLinkGroup.mock.invocationCallOrder[0] ?? Infinity
    );
    expect(socket.groupMetadata).toHaveBeenCalledWith('created-1@g.us');
    expect(socket.communityFetchLinkedGroups).toHaveBeenCalledWith('community@g.us');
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

    await expect(adapter.createCommunitySubgroup(
      'Launch Crew',
      ['351900000001@s.whatsapp.net'],
      'community@g.us'
    )).resolves.toMatchObject({
      chatId: 'created-1@g.us',
      parentCommunityJid: 'community@g.us',
      linkVerified: true
    });
  });

  it('preserves the created standalone group when Baileys cannot verify its link', async () => {
    vi.useFakeTimers();
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], { connectionUpdates: [{ connection: 'open' }] });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });

    try {
      await adapter.start({});
      const socket = (baileys as { makeWASocket: ReturnType<typeof vi.fn> }).makeWASocket.mock.results[0]?.value as {
        communityLinkGroup: ReturnType<typeof vi.fn>;
      };
      socket.communityLinkGroup = vi.fn(async () => undefined);
      const outcome = adapter.createCommunitySubgroup(
        'Launch Crew',
        ['351900000001@s.whatsapp.net'],
        'community@g.us'
      ).catch((error: unknown) => error);
      await vi.advanceTimersByTimeAsync(4_000);
      const error = await outcome;

      expect(error).toBeInstanceOf(TransportCommunitySubgroupCreationError);
      expect(error).toMatchObject({
        providerId: 'baileys',
        parentCommunityJid: 'community@g.us',
        created: {
          chatId: 'created-1@g.us',
          title: 'Launch Crew'
        },
        cause: expect.objectContaining({
          code: 'community_link_failed',
          mutationAcknowledged: true
        })
      });
    } finally {
      vi.useRealTimers();
    }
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
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    const baileys = fakeBaileysModule([], {
      connectionUpdates: [{ connection: 'open' }],
      socketUser: { id: '351111111111:1@s.whatsapp.net', notify: 'Magnelson', name: 'Saved Bot' }
    });
    const adapter = new BaileysAdapter({ WA_PAIRING_PHONE_NUMBER: '' } as never, {
      authPath,
      importBaileys: async () => baileys
    });
    const onReady = vi.fn();

    await adapter.start({ onReady });
    await waitUntil(() => onReady.mock.calls.length > 0);

    expect(onReady).toHaveBeenCalledWith('351111111111@s.whatsapp.net', { displayName: 'Magnelson' });
  });

  it('falls back to the Baileys auth credentials contact name', async () => {
    const authPath = mkdtempSync(path.join(tmpdir(), 'wabp-baileys-auth-'));
    writeFileSync(path.join(authPath, 'creds.json'), JSON.stringify({
      me: { id: '351111111111@s.whatsapp.net', notify: 'Magnelson Creds', name: 'Saved Creds' },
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

    expect(onReady).toHaveBeenCalledWith('351111111111@s.whatsapp.net', { displayName: 'Magnelson Creds' });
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
      let createdGroupCount = 0;
      const emit = vi.fn((event: string, value: unknown) => {
        for (const listener of listeners.get(event) ?? []) {
          listener(value);
        }
      });
      return {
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
        waitForSocketOpen: vi.fn(async () => undefined),
        generateMessageTag: vi.fn(() => 'tag-1'),
        groupCreate: vi.fn(async (subject: string, participants: string[]) => ({
          id: `created-${++createdGroupCount}@g.us`,
          subject,
          participants: participants.map((id) => ({ id }))
        })),
        communityCreateGroup: vi.fn(async () => {
          throw new Error('Direct community group creation must not be used.');
        }),
        groupMetadata: vi.fn(async (jid: string) => ({
          ...(options.groupMetadata ?? {
            id: jid,
            subject: 'Group',
            participants: []
          }),
          ...(linkedParents.has(jid) ? { linkedParent: linkedParents.get(jid) } : {})
        })),
        communityLinkGroup: vi.fn(async (childGroupJid: string, parentCommunityJid: string) => {
          linkedParents.set(childGroupJid, parentCommunityJid);
        }),
        communityUnlinkGroup: vi.fn(async (childGroupJid: string) => {
          linkedParents.delete(childGroupJid);
        }),
        communityFetchLinkedGroups: vi.fn(async (parentCommunityJid: string) => ({
          linkedGroups: [...linkedParents.entries()]
            .filter(([, parentJid]) => parentJid === parentCommunityJid)
            .map(([id]) => ({ id, subject: id }))
        })),
        requestPairingCode: vi.fn(async (phoneNumber: string, requestOptions: unknown) => {
          const code = options.requestPairingCode
            ? await options.requestPairingCode(phoneNumber, requestOptions, config.auth.creds)
            : 'ABCD1234';
          config.auth.creds.pairingCode = code;
          emit('creds.update', config.auth.creds);
          return code;
        })
      };
    }),
    fetchLatestWaWebVersion: vi.fn(options.fetchLatestWaWebVersion ?? (async () => ({
      version: [2, 3000, 1035194821],
      isLatest: true
    }))),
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
