import { describe, expect, it, vi } from 'vitest';
import { buildGroupParticipantIdentityEvidence } from '../../src/platform/identity/groupParticipantIdentityEvidence';
import { NativeGroupMutationPacer } from '../../src/platform/transport/nativeGroupMutationPacer';
import type { ProtocolNode } from '../../src/platform/transport/protocol/protocolNode';
import {
  TransportCommunityLinkError,
  TransportCommunitySubgroupCandidateCreationError,
  TransportCommunitySubgroupPreCreateError,
  TransportProviderUnavailableError
} from '../../src/platform/transport/transportErrors';
import { consumeTransportRateLimitObservation } from '../../src/platform/transport/transportRateLimitObservation';
import { WhatsmeowRpcAdapter } from '../../src/platform/transport/whatsmeowRpcAdapter';
import { IdentityAddressTestDouble } from '../identityAddressTestDouble';
import {
  answerWithBaileysStyleSocket,
  fakeProtocolDaemon,
  isGroupMetadataQuery,
  type FakeProtocolDaemon
} from '../support/fakeProtocolDaemon';
import {
  baileysIqRejection,
  createFakeWhatsAppSocket,
  type FakeWhatsAppSocket,
  type FakeWhatsAppSocketOptions
} from '../support/fakeWhatsAppSocket';

/**
 * The community suite: the community scenarios of the Baileys adapter tests (removed with Baileys on
 * 12-09), run on the whatsmeow adapter. It hosts the CommunityOperations Baileys hosted; here it
 * reaches the simulated WhatsApp (the fake socket the Baileys tests used) through the daemon's
 * protocol bridge, so every stanza, metadata read, privacy token read and ledger write crosses the
 * HTTP boundary the production daemon serves.
 *
 * Mapping from the Baileys tests: stanzas sent are read from `daemon.sent` (metadata reads appear
 * as w:g2 `query` stanzas), the ledger from the daemon instead of the auth-path file, Baileys
 * unpair or relink resets become `adapter.unpair()`, a socket close or replacement becomes the
 * daemon's `disconnected` event, and an adapter restart is a new adapter on the same daemon state.
 *
 * Not ported, as Baileys-only: a token lookup that returns keys outside the IAS-selected JID (the
 * Baileys auth key store; the daemon answers for exactly the JID asked), late readiness from a
 * replaced socket generation and a replacement closing before construction settles (Baileys socket
 * construction; the daemon is one connection), and the 405 WhatsApp Web version refresh. Not ported
 * either, as they are not CommunityOperations paths on whatsmeow (the daemon serves them natively):
 * participant add/remove/promote/demote/approve/reject rows, createGroup, createCommunity, and the
 * Baileys group and contact caches.
 */

const BOT_USER_JID = '351111111111:1@s.whatsapp.net';

const identityAddresses = new IdentityAddressTestDouble([{
  wid: '351111111111@c.us',
  aliases: [
    '351111111111@c.us',
    '351111111111@s.whatsapp.net',
    '100000000000021@lid'
  ],
  deliveryChatId: '100000000000021@lid',
  identityId: 'identity:connected-bot'
}]);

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

interface ParityOptions extends FakeWhatsAppSocketOptions {
  /** The ledger the daemon already holds for the account (the Baileys tests wrote it to the auth path). */
  ledger?: unknown;
  /** Whether the daemon's session is paired and connected; true unless a test says otherwise. */
  ready?: boolean | undefined;
  privacyTokens?: Map<string, Uint8Array> | undefined;
  nativeGroupMutationPacer?: NativeGroupMutationPacer | undefined;
  /** Runs before the daemon sees each request (`METHOD /path`), e.g. to hold one at a gate. */
  beforeRequest?: ((route: string) => Promise<void> | void) | undefined;
}

/**
 * The account as the live daemon reports it in /v1/health (platformUserWid): no device, number@c.us.
 * The scenarios name it the way a Baileys socket did; the adapter must accept the daemon's form.
 */
function daemonReportedUserJid(socketUserJid: string): string {
  return socketUserJid.replace(/^(\d+)(?::\d+)?@s\.whatsapp\.net$/, '$1@c.us');
}

/** A WhatsmeowRpcAdapter on the fake daemon, whose protocol bridge the simulated WhatsApp answers. */
function whatsmeowOnSimulatedWhatsApp(options: ParityOptions = {}) {
  let session = createFakeWhatsAppSocket(options);
  const lid = options.socketUser?.lid;
  const daemon: FakeProtocolDaemon = fakeProtocolDaemon({
    userJid: daemonReportedUserJid(String(options.socketUser?.id ?? BOT_USER_JID)),
    lid: typeof lid === 'string' ? lid : undefined,
    ready: options.ready ?? true,
    // A not-yet-ready session here is a paired one that is still connecting (Baileys: registered creds).
    paired: true,
    privacyTokens: options.privacyTokens,
    ledgerPayload: options.ledger === undefined ? undefined : JSON.stringify(options.ledger),
    answer: (node) => answerWithBaileysStyleSocket(session.socket)(node),
    routes: {
      'POST /v1/unpair': () => {
        daemon.state.ready = false;
        daemon.state.paired = false;
        return { ok: true, ready: false };
      },
      'POST /v1/stop': () => ({ ok: true, ready: daemon.state.ready })
    }
  });
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    await options.beforeRequest?.(`${(init?.method ?? 'GET').toUpperCase()} ${url.pathname}`);
    return daemon.fetchImpl(input, init);
  }) as typeof fetch;
  const newAdapter = () => new WhatsmeowRpcAdapter({
    WA_WHATSMEOW_DAEMON_URL: 'http://127.0.0.1:32145',
    WA_WHATSMEOW_DAEMON_COMMAND: '/usr/local/bin/wabp-whatsmeow-daemon',
    WA_PAIRING_PHONE_NUMBER: ''
  } as never, {
    spawnDaemon: false,
    fetchImpl,
    identityAddresses,
    legacyCommunityLedgerDirectory: '',
    ...(options.nativeGroupMutationPacer ? { nativeGroupMutationPacer: options.nativeGroupMutationPacer } : {})
  });
  const harness = {
    daemon,
    adapter: newAdapter(),
    /** The simulated WhatsApp session the daemon's bridge currently reaches. */
    get socket(): FakeWhatsAppSocket {
      return session.socket;
    },
    /** WhatsApp's session was replaced (a reconnect): later stanzas reach a fresh simulated session. */
    replaceSession(): FakeWhatsAppSocket {
      session = createFakeWhatsAppSocket(options);
      return session.socket;
    },
    /**
     * An adapter restart: a new adapter on the same daemon state (ledger included), reaching a
     * fresh simulated session, as a new fake Baileys module gave the Baileys tests.
     */
    restart(): WhatsmeowRpcAdapter {
      harness.replaceSession();
      daemon.state.ready = true;
      harness.adapter = newAdapter();
      return harness.adapter;
    }
  };
  return harness;
}

/** A stanza as the simulated WhatsApp receives it, for tests that wrap its `query`. */
type StanzaRequest = { attrs: Record<string, string>; content?: Array<{ tag?: string }> };

/** Delivers a daemon event as the event stream would. */
async function deliverDaemonEvent(adapter: WhatsmeowRpcAdapter, event: Record<string, unknown>): Promise<void> {
  await (adapter as unknown as { handleEvent(event: unknown): Promise<void> }).handleEvent({
    at: new Date().toISOString(),
    ...event
  });
}

/** The tag of a stanza's operation child (create, sub_groups, links, unlink, revoke, query, ...). */
function operationTag(node: ProtocolNode): string | undefined {
  const first = Array.isArray(node.content) ? node.content[0] : undefined;
  return first?.tag;
}

/** The stanzas of one operation the adapter sent through the bridge, metadata reads excluded. */
function sentOperations(daemon: FakeProtocolDaemon, tag: string): ProtocolNode[] {
  return daemon.sent.filter((node) => !isGroupMetadataQuery(node) && operationTag(node) === tag);
}

function metadataReads(daemon: FakeProtocolDaemon): ProtocolNode[] {
  return daemon.sent.filter(isGroupMetadataQuery);
}

/** The ledger the daemon holds, as the Baileys tests read the auth-path file (throws when absent). */
function readDaemonLedger(daemon: FakeProtocolDaemon): {
  version: number;
  entries: Array<Record<string, unknown>>;
} {
  if (daemon.state.ledgerPayload === undefined) {
    throw new Error('The daemon holds no community mutation ledger.');
  }
  return JSON.parse(daemon.state.ledgerPayload) as {
    version: number;
    entries: Array<Record<string, unknown>>;
  };
}

/** The daemon's ledger entries; none when it holds no ledger (Baileys: no ledger file). */
function daemonLedgerEntries(daemon: FakeProtocolDaemon): Array<Record<string, unknown>> {
  return daemon.state.ledgerPayload === undefined ? [] : readDaemonLedger(daemon).entries;
}

/** Lets the adapter's HTTP round trips to the fake daemon run (a Baileys call needed one tick). */
async function settle(): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, 20));
}

describe('whatsmeow community parity with the Baileys adapter', () => {
  it('rejects non-group JIDs at the community mutation boundary', async () => {
    const { adapter, daemon } = whatsmeowOnSimulatedWhatsApp();

    await expect(adapter.linkCommunityGroup(
      '351900000001@s.whatsapp.net',
      'community@g.us'
    )).rejects.toThrow('community mutation requires an exact @g.us JID');
    await expect(adapter.linkCommunityGroup(
      'child@g.us',
      '351900000001@s.whatsapp.net'
    )).rejects.toThrow('community mutation requires an exact @g.us JID');

    expect(daemon.calls).toEqual([]);
  });

  it('fails closed when the durable mutation ledger contains a non-group JID', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp({
      ledger: {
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
      }
    });

    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .rejects.toThrow('community mutation requires an exact @g.us JID');
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
    expect(sentOperations(daemon, 'links')).toHaveLength(0);
  });

  it('migrates an exhausted legacy atomic fence to a readback-only tombstone', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp({
      ledger: {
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
      }
    });

    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .rejects.toMatchObject({
        mutationDisposition: 'not_attempted',
        recoveryDisposition: 'verify_only'
      });
    expect(readDaemonLedger(daemon).entries).toEqual([
      expect.objectContaining({
        state: 'verify_only',
        mutationEpoch: 1,
        observationCount: 1,
        negativeObservationCount: 1,
        lastMutationOutcome: 'not_attempted',
        readbackOnly: true
      })
    ]);
    expect(sentOperations(daemon, 'links')).toHaveLength(0);
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
  });

  it('replaces a resolved unlink ledger with a verify-only link tombstone', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp({
      ledger: {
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
      }
    });
    await socket.communityLinkGroup('child@g.us', 'community@g.us');
    socket.communityLinkGroup.mockClear();

    await expect(adapter.linkCommunityGroup(
      'child@g.us',
      'community@g.us',
      [],
      [],
      { mutationPolicy: 'verify_only' }
    )).resolves.toBeUndefined();
    expect(readDaemonLedger(daemon).entries).toEqual([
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
    expect(sentOperations(daemon, 'links')).toHaveLength(0);
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
  });

  it('owns community link and unlink mutations', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp();

    await adapter.linkCommunityGroup('child@g.us', 'community@g.us');
    await adapter.unlinkCommunityGroup('child@g.us', 'community@g.us');

    expect(socket.communityLinkGroup).toHaveBeenCalledWith('child@g.us', 'community@g.us');
    expect(socket.communityUnlinkGroup).toHaveBeenCalledWith('child@g.us', 'community@g.us');
    expect(sentOperations(daemon, 'links')).toHaveLength(1);
    expect(sentOperations(daemon, 'unlink')).toHaveLength(1);
  });

  it('uses the bounded first-success link request plan', async () => {
    const { adapter, daemon } = whatsmeowOnSimulatedWhatsApp();

    await adapter.linkCommunityGroup('child@g.us', 'community@g.us');

    // Both sub_groups reads, the exact child and parent readiness reads, the raw link, and the
    // post-mutation child conflict fence: a bounded six IQs.
    expect(metadataReads(daemon)).toHaveLength(3);
    expect(sentOperations(daemon, 'sub_groups')).toHaveLength(2);
    expect(sentOperations(daemon, 'links')).toHaveLength(1);
    expect(sentOperations(daemon, 'revoke')).toHaveLength(0);
  });

  it('rejects an explicit different child parent even after an acknowledged link appears in the parent list', async () => {
    const { adapter, socket } = whatsmeowOnSimulatedWhatsApp();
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
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp();
    socket.communityFetchLinkedGroups.mockResolvedValue({
      linkedGroups: [{ id: 'child@g.us', subject: 'Child' }]
    });

    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .resolves.toBeUndefined();
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
    expect(sentOperations(daemon, 'links')).toHaveLength(0);
  });

  it.each([400, 429])(
    'classifies a definitive group-create rejection %s as retryable without a child checkpoint',
    async (statusCode) => {
      const { adapter, socket } = whatsmeowOnSimulatedWhatsApp();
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
      socket.query.mockRejectedValueOnce(rejection);

      const failure = await adapter.createCommunitySubgroupCandidate(
        'Sesimbra',
        'community@g.us',
        participantEvidence()
      ).catch((error: unknown) => error);

      expect(failure).toBeInstanceOf(TransportCommunitySubgroupPreCreateError);
      expect(failure).toMatchObject({
        stage: 'create_standalone',
        providerId: 'whatsmeow',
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
    const { adapter, socket } = whatsmeowOnSimulatedWhatsApp();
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
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp();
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
    expect(daemon.sent.filter((node) => !isGroupMetadataQuery(node))[0]).toMatchObject({
      content: [{
        tag: 'create',
        content: expect.arrayContaining([{
          tag: 'linked_parent',
          attrs: { jid: 'community@g.us' }
        }])
      }]
    });
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
    expect(daemon.state.ledgerPayload).toBeUndefined();
  });

  it('serializes community mutations inside the authoritative adapter', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp();
    let releaseLink!: () => void;
    const linkGate = new Promise<void>((resolve) => {
      releaseLink = resolve;
    });
    const applyLink = socket.communityLinkGroup;
    socket.communityLinkGroup = vi.fn(async (...args: [string, string]) => {
      await linkGate;
      await applyLink(...args);
    });

    const linking = adapter.linkCommunityGroup('child@g.us', 'community@g.us');
    await vi.waitFor(() => expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1));
    const unlinking = adapter.unlinkCommunityGroup('child@g.us', 'community@g.us');
    await settle();
    expect(socket.communityUnlinkGroup).not.toHaveBeenCalled();
    expect(sentOperations(daemon, 'unlink')).toHaveLength(0);

    releaseLink();
    await expect(linking).resolves.toBeUndefined();
    await expect(unlinking).resolves.toBeUndefined();
    expect(socket.communityUnlinkGroup).toHaveBeenCalledTimes(1);
  });

  it('generation-fences queued community mutations before operator unpair resets auth', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp();
    let releaseMutation!: () => void;
    const mutationGate = new Promise<void>((resolve) => {
      releaseMutation = resolve;
    });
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
    await settle();
    expect(daemon.calls).not.toContain('POST /v1/unpair');

    releaseMutation();
    await expect(first).rejects.toThrow('lifecycle changed during community mutation');
    await expect(second).rejects.toThrow('lifecycle changed during community mutation');
    await expect(unpairing).resolves.toBeUndefined();
    expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1);
    expect(daemon.calls.filter((route) => route === 'POST /v1/unpair')).toHaveLength(1);
    expect(daemonLedgerEntries(daemon)).toEqual([]);
  });

  it('generation-fences an in-flight community mutation before a relink resets auth', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp();
    let releaseMutation!: () => void;
    const mutationGate = new Promise<void>((resolve) => {
      releaseMutation = resolve;
    });
    const applyLink = socket.communityLinkGroup;
    socket.communityLinkGroup = vi.fn(async (...args: [string, string]) => {
      await mutationGate;
      await applyLink(...args);
    });

    const linking = adapter.linkCommunityGroup('child@g.us', 'community@g.us');
    void linking.catch(() => undefined);
    await vi.waitFor(() => expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1));
    const preparing = adapter.unpair();
    releaseMutation();

    await expect(linking).rejects.toThrow('lifecycle changed during community mutation');
    await expect(preparing).resolves.toBeUndefined();
    expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1);
    expect(daemonLedgerEntries(daemon)).toEqual([]);
  });

  it('fails closed when managed completion has no atomic fence to reload', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp();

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
    expect(readDaemonLedger(daemon).entries).toEqual([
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
    expect(sentOperations(daemon, 'links')).toHaveLength(0);
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
  });

  it('atomically creates a creator-only linked subgroup and fences later completion to readback', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp();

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

    const createRequests = sentOperations(daemon, 'create');
    expect(createRequests).toHaveLength(1);
    expect(createRequests[0]).toMatchObject({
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
    expect(sentOperations(daemon, 'sub_groups')).toHaveLength(1);
    expect(sentOperations(daemon, 'sub_groups')[0]?.attrs.to).toBe('community@g.us');
    const reads = metadataReads(daemon);
    expect(reads[0]?.attrs.to).toBe('community@g.us');
    expect(reads.map((node) => node.attrs.to)).toContain('120363400000000001@g.us');
    // The parent is read before the create stanza, and the created child after it.
    const firstRead = daemon.sent.indexOf(reads[0]!);
    const create = daemon.sent.indexOf(createRequests[0]!);
    const secondRead = daemon.sent.indexOf(reads[1]!);
    expect(firstRead).toBeLessThan(create);
    expect(create).toBeLessThan(secondRead === -1 ? Infinity : secondRead);

    expect(readDaemonLedger(daemon)).toMatchObject({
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
    expect(readDaemonLedger(daemon).entries).toEqual([
      expect.objectContaining({
        state: 'verify_only',
        mutationEpoch: 1,
        observationCount: 0,
        negativeObservationCount: 0,
        lastMutationOutcome: 'not_attempted',
        readbackOnly: true
      })
    ]);
    expect(sentOperations(daemon, 'links')).toHaveLength(0);
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
  });

  it('waits for one-sided atomic parent propagation without sending a standalone link mutation', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp();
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
    expect(readDaemonLedger(daemon).entries).toEqual([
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
    expect(readDaemonLedger(daemon).entries).toEqual([
      expect.objectContaining({
        state: 'verify_only',
        mutationEpoch: 1,
        observationCount: 0,
        negativeObservationCount: 0,
        lastMutationOutcome: 'not_attempted',
        readbackOnly: true
      })
    ]);
    expect(sentOperations(daemon, 'links')).toHaveLength(0);
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
  });

  it('checkpoints the exact atomic child when neither parent readback has propagated yet', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp();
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
    expect(readDaemonLedger(daemon).entries).toEqual([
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
    expect(sentOperations(daemon, 'create')).toHaveLength(1);
    expect(sentOperations(daemon, 'links')).toHaveLength(0);
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
  });

  it('fails closed after stable negative atomic-link readback without restoring the mutation budget', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp();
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
    expect(readDaemonLedger(daemon).entries).toEqual([
      expect.objectContaining({
        state: 'operator_required',
        mutationEpoch: 1,
        observationCount: 2,
        negativeObservationCount: 2,
        lastMutationOutcome: 'not_attempted'
      })
    ]);
    expect(sentOperations(daemon, 'links')).toHaveLength(0);
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
  });

  it('retains the atomic-link verification fence across an adapter restart', async () => {
    const harness = whatsmeowOnSimulatedWhatsApp();
    const { daemon } = harness;
    const firstAdapter = harness.adapter;
    const candidate = await firstAdapter.createCommunitySubgroupCandidate(
      'Launch Crew',
      'community@g.us',
      participantEvidence()
    );
    expect(readDaemonLedger(daemon).entries).toHaveLength(1);
    await firstAdapter.stop();

    const secondAdapter = harness.restart();
    const secondSocket = harness.socket;
    const sentBeforeSecond = daemon.sent.length;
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
    expect(readDaemonLedger(daemon).entries).toEqual([
      expect.objectContaining({
        state: 'verify_only',
        mutationEpoch: 1,
        observationCount: 0,
        negativeObservationCount: 0,
        lastMutationOutcome: 'not_attempted',
        readbackOnly: true
      })
    ]);
    expect(daemon.sent.slice(sentBeforeSecond).filter((node) => operationTag(node) === 'links')).toHaveLength(0);
    expect(secondSocket.communityLinkGroup).not.toHaveBeenCalled();

    await secondAdapter.stop();
    const thirdAdapter = harness.restart();
    const thirdSocket = harness.socket;
    const sentBeforeThird = daemon.sent.length;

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
    expect(readDaemonLedger(daemon).entries).toEqual([
      expect.objectContaining({
        state: 'operator_required',
        mutationEpoch: 1,
        observationCount: 2,
        negativeObservationCount: 2,
        lastMutationOutcome: 'not_attempted',
        readbackOnly: true
      })
    ]);
    expect(daemon.sent.slice(sentBeforeThird).filter((node) => operationTag(node) === 'links')).toHaveLength(0);
    expect(thirdSocket.communityLinkGroup).not.toHaveBeenCalled();
  });

  it('includes an IAS-authorized LID-keyed trusted-contact token in the creator create row', async () => {
    const privacyToken = Buffer.from('trusted-contact-token');
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp({
      privacyTokens: new Map([['100000000000001@lid', new Uint8Array(privacyToken)]])
    });
    const evidence = participantEvidence(
      'creator-id',
      '351900000001@s.whatsapp.net',
      '100000000000001@lid'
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

    expect(daemon.privacyTokenReads).toEqual(['100000000000001@lid']);
    const createRequest = sentOperations(daemon, 'create')[0];
    expect(createRequest).toMatchObject({
      content: [{
        content: [
          {
            tag: 'participant',
            attrs: { jid: '351900000001@s.whatsapp.net' },
            // The token crosses the bridge as bytes.
            content: [{ tag: 'privacy', attrs: {}, content: new Uint8Array(privacyToken) }]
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

  it('generation-fences candidate preparation before the raw create IQ', async () => {
    let releaseTokenLookup!: () => void;
    const tokenLookupGate = new Promise<void>((resolve) => {
      releaseTokenLookup = resolve;
    });
    let tokenLookups = 0;
    const { adapter, daemon } = whatsmeowOnSimulatedWhatsApp({
      beforeRequest: async (route) => {
        if (route === 'POST /v1/protocol/privacy-token') {
          tokenLookups += 1;
          await tokenLookupGate;
        }
      }
    });

    const candidate = adapter.createCommunitySubgroupCandidate(
      'Launch Crew',
      'community@g.us',
      participantEvidence()
    );
    void candidate.catch(() => undefined);
    await vi.waitFor(() => expect(tokenLookups).toBe(1));
    const preparing = adapter.unpair();
    releaseTokenLookup();

    await expect(candidate).rejects.toMatchObject({
      certainty: 'not_created',
      retryableWithoutCheckpoint: true,
      details: { phase: 'group_create' }
    });
    await expect(preparing).resolves.toBeUndefined();
    expect(sentOperations(daemon, 'create')).toHaveLength(0);
  });

  it('checkpoints a technical creator outcome when the session generation changes after raw creation', async () => {
    const harness = whatsmeowOnSimulatedWhatsApp();
    const { adapter, daemon, socket } = harness;
    let releaseCreateResponse!: () => void;
    const createResponseGate = new Promise<void>((resolve) => {
      releaseCreateResponse = resolve;
    });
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
    await vi.waitFor(() => expect(sentOperations(daemon, 'create')).toHaveLength(1));
    const preparing = adapter.unpair();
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
    expect(daemonLedgerEntries(daemon)).toEqual([]);

    const recoveryAdapter = harness.restart();
    const recoverySocket = harness.socket;
    const sentBeforeRecovery = daemon.sent.length;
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
    expect(readDaemonLedger(daemon).entries).toEqual([
      expect.objectContaining({
        operation: 'link',
        childGroupJid: '120363400000000001@g.us',
        parentCommunityJid: 'community@g.us',
        mutationEpoch: 1,
        readbackOnly: true
      })
    ]);
    expect(daemon.sent.slice(sentBeforeRecovery).filter((node) => operationTag(node) === 'links')).toHaveLength(0);
    expect(recoverySocket.communityLinkGroup).not.toHaveBeenCalled();
  });

  it('uses fresh creator membership as final truth after a provisional raw 403', async () => {
    const { adapter } = whatsmeowOnSimulatedWhatsApp({
      candidateCreatorResponse: {
        errorCode: 403,
        addRequest: { code: 'pending-code', expiration: '1786500000' }
      }
    });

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

  it('returns a created subgroup candidate while observing a creator-row 429', async () => {
    const { adapter, daemon } = whatsmeowOnSimulatedWhatsApp({
      candidateCreatorResponse: { errorCode: 429 }
    });

    const candidate = await adapter.createCommunitySubgroupCandidate(
      'Launch Crew',
      'community@g.us',
      participantEvidence()
    );

    expect(candidate.participants['351900000001@s.whatsapp.net']?.statusCode).toBe(429);
    expect(consumeTransportRateLimitObservation(candidate)).toMatchObject({
      providerId: 'whatsmeow',
      method: 'createCommunitySubgroupCandidate',
      outcome: 'rejected'
    });
    expect(metadataReads(daemon)).toHaveLength(1);
    expect(sentOperations(daemon, 'sub_groups')).toHaveLength(0);
  });

  it('checkpoints the exact created child when raw creator aliases contradict IAS', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp({
      candidateCreatorResponse: {
        jid: '100000000000001@lid',
        phoneNumber: '351999999999@s.whatsapp.net'
      }
    });

    const failure = await adapter.createCommunitySubgroupCandidate(
      'Launch Crew',
      'community@g.us',
      participantEvidence(
        'creator-id',
        '351900000001@s.whatsapp.net',
        '100000000000001@lid'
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
    expect(sentOperations(daemon, 'create')).toHaveLength(1);
    expect(sentOperations(daemon, 'links')).toHaveLength(0);
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
    expect(readDaemonLedger(daemon).entries).toEqual([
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
    const { adapter, socket } = whatsmeowOnSimulatedWhatsApp();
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
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp();

    await expect(adapter.createCommunitySubgroupCandidate(
      'Launch Crew',
      '351900000002@s.whatsapp.net',
      participantEvidence()
    )).rejects.toMatchObject({
      certainty: 'not_created',
      details: { phase: 'validate_request' }
    });
    expect(socket.groupCreate).not.toHaveBeenCalled();
    expect(sentOperations(daemon, 'create')).toHaveLength(0);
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
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp();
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
    expect(sentOperations(daemon, 'create')).toHaveLength(0);
  });

  it('clears one exact creator pending invite without issuing a community link IQ', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp();

    await expect(adapter.clearCommunityPendingInviteV4Participants(
      'child@g.us',
      [participantEvidence('creator-id', '351900000001@s.whatsapp.net', '10000000000029@lid')]
    )).resolves.toEqual({
      childGroupJid: 'child@g.us',
      participants: [{
        identityId: 'creator-id',
        requestedWid: '351900000001@s.whatsapp.net',
        observed: { jid: '351900000001@s.whatsapp.net' },
        status: 'already_absent'
      }]
    });
    expect(sentOperations(daemon, 'revoke')).toHaveLength(1);
    expect(sentOperations(daemon, 'links')).toHaveLength(0);
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
  });

  it('revokes only exact persisted invite-v4 evidence before the sole link IQ', async () => {
    let nowMs = 10_000;
    const sleep = vi.fn(async (milliseconds: number) => {
      nowMs += milliseconds;
    });
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp({
      nativeGroupMutationPacer: new NativeGroupMutationPacer({
        now: () => nowMs,
        policy: () => ({ quietPeriodMs: 2_000, jitterMs: 500 }),
        random: () => 0.5,
        sleep
      })
    });

    await adapter.linkCommunityGroup(
      'child@g.us',
      'community@g.us',
      [],
      [{
        participantEvidence: participantEvidence(
          'creator-id',
          '351900000001@s.whatsapp.net',
          '10000000000029@lid'
        ),
        providerWid: '10000000000029@lid'
      }]
    );

    const mutationTags = daemon.sent
      .map(operationTag)
      .filter((tag) => tag === 'revoke' || tag === 'links');
    expect(mutationTags).toEqual(['revoke', 'links']);
    expect(sentOperations(daemon, 'revoke')[0]).toMatchObject({
      attrs: { to: 'child@g.us' },
      content: [{
        tag: 'revoke',
        content: [{ attrs: { jid: '10000000000029@lid' } }]
      }]
    });
    expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1);
    expect(sleep).toHaveBeenCalledWith(2_250, expect.any(AbortSignal));
  });

  it('retains exact invite-v4 evidence across epoch-zero readback reconciliation', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp({
      nativeGroupMutationPacer: new NativeGroupMutationPacer({
        policy: () => ({ quietPeriodMs: 0, jitterMs: 0 })
      })
    });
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
          '10000000000029@lid'
        ),
        providerWid: '10000000000029@lid'
      }]
    );

    await expect(invoke()).rejects.toMatchObject({ recoveryDisposition: 'verify_only' });
    await expect(invoke()).rejects.toMatchObject({ recoveryDisposition: 'verify_only' });
    await expect(invoke()).rejects.toMatchObject({ recoveryDisposition: 'mutation_allowed' });
    await expect(invoke()).resolves.toBeUndefined();

    const mutationTags = daemon.sent
      .map(operationTag)
      .filter((tag) => tag === 'revoke' || tag === 'links');
    expect(mutationTags).toEqual(['revoke', 'links']);
    expect(sentOperations(daemon, 'revoke')[0]).toMatchObject({
      content: [{ content: [{ attrs: { jid: '10000000000029@lid' } }] }]
    });
  });

  it('bounds ambiguous invite-v4 revocation retries and leaves ordinary link calls halted', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp();
    const query = socket.query;
    socket.query = vi.fn(async (request: StanzaRequest) => {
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
          '10000000000029@lid'
        ),
        providerWid: '10000000000029@lid'
      }]
    );

    await expect(invoke()).rejects.toMatchObject({ recoveryDisposition: 'verify_only' });
    await expect(invoke()).rejects.toMatchObject({ recoveryDisposition: 'verify_only' });
    await expect(invoke()).rejects.toMatchObject({ recoveryDisposition: 'mutation_allowed' });
    await expect(invoke()).rejects.toMatchObject({ recoveryDisposition: 'operator_required' });
    await expect(invoke()).rejects.toMatchObject({ recoveryDisposition: 'operator_required' });
    expect(sentOperations(daemon, 'revoke')).toHaveLength(2);
    expect(sentOperations(daemon, 'links')).toHaveLength(0);
  });

  it.each([400, 433])('surfaces nested link-row refusal %s as not attempted without a second IQ', async (statusCode) => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp();
    const originalQuery = socket.query;
    socket.query = vi.fn(async (request: StanzaRequest) => {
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
    expect(sentOperations(daemon, 'links')).toHaveLength(1);
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();
    expect(readDaemonLedger(daemon).entries).toEqual([
      expect.objectContaining({
        state: 'operator_required',
        mutationEpoch: 1,
        lastMutationOutcome: 'rejected'
      })
    ]);
  });

  it('accepts a failed link response only when readback proves the link', async () => {
    const { adapter, socket } = whatsmeowOnSimulatedWhatsApp();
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

  it('preserves a created candidate when fresh metadata cannot identify it', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp();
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
    expect(readDaemonLedger(daemon).entries).toEqual([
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
    const harness = whatsmeowOnSimulatedWhatsApp();
    const { daemon } = harness;
    const firstAdapter = harness.adapter;
    const firstSocket = harness.socket;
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
    expect(sentOperations(daemon, 'sub_groups')).toHaveLength(1);
    expect(readDaemonLedger(daemon).entries).toEqual([
      expect.objectContaining({
        state: 'verify_only',
        mutationEpoch: 1,
        observationCount: 0,
        negativeObservationCount: 0,
        lastMutationOutcome: 'rate_overlimit'
      })
    ]);

    await firstAdapter.stop();
    const secondAdapter = harness.restart();
    const secondSocket = harness.socket;

    const transition = await secondAdapter.linkCommunityGroup(
      'child@g.us',
      'community@g.us'
    ).catch((error: unknown) => error);
    expect(transition).toBeInstanceOf(TransportCommunityLinkError);
    expect(transition).toMatchObject({ recoveryDisposition: 'verify_only' });
    expect(secondSocket.communityLinkGroup).not.toHaveBeenCalled();
    expect(readDaemonLedger(daemon).entries).toEqual([
      expect.objectContaining({
        state: 'verify_only',
        mutationEpoch: 1,
        observationCount: 1,
        negativeObservationCount: 1
      })
    ]);
  });

  it('defers verification when an acknowledged link readback is rate-limited', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp();
    const query = socket.query;
    let parentReadCount = 0;
    socket.query = vi.fn(async (request: StanzaRequest) => {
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
      cause: expect.objectContaining({ statusCode: 429, providerId: 'whatsmeow' })
    });
    expect(socket.communityLinkGroup).toHaveBeenCalledOnce();
    expect(parentReadCount).toBe(2);
    expect(readDaemonLedger(daemon).entries).toEqual([
      expect.objectContaining({
        state: 'verify_only',
        lastMutationOutcome: 'acknowledged',
        observationCount: 0
      })
    ]);
  });

  it('converges an acknowledged delayed link by readback without sending another mutation', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp();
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
    expect(readDaemonLedger(daemon).entries).toEqual([]);
  });

  it('caps a never-applied link at one semantic mutation and then requires an operator', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp();
    socket.communityLinkGroup = vi.fn(async () => undefined);

    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .rejects.toMatchObject({ recoveryDisposition: 'verify_only' });
    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .rejects.toMatchObject({ recoveryDisposition: 'operator_required' });
    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .rejects.toMatchObject({ recoveryDisposition: 'operator_required' });
    expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1);
    expect(sentOperations(daemon, 'links')).toHaveLength(1);
    expect(readDaemonLedger(daemon).entries).toEqual([
      expect.objectContaining({
        state: 'operator_required',
        mutationEpoch: 1,
        lastMutationOutcome: 'acknowledged'
      })
    ]);
  });

  it('rearms a never-attempted epoch-zero operator halt only after strict unlinked readback', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp({
      ledger: {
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
      }
    });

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
    expect(sentOperations(daemon, 'links')).toHaveLength(0);
    expect(readDaemonLedger(daemon).entries).toEqual([
      expect.objectContaining({
        state: 'mutation_allowed',
        mutationEpoch: 0,
        lastMutationOutcome: 'not_attempted'
      })
    ]);

    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .resolves.toBeUndefined();
    expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1);
    expect(readDaemonLedger(daemon).entries).toEqual([]);
  });

  it('does not persist an explicit rearm across a lifecycle change during parent readback', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp({
      ledger: {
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
      }
    });
    let releaseParentRead!: () => void;
    const parentReadGate = new Promise<void>((resolve) => {
      releaseParentRead = resolve;
    });
    let noteParentReadStarted!: () => void;
    const parentReadStarted = new Promise<void>((resolve) => {
      noteParentReadStarted = resolve;
    });
    const query = socket.query;
    socket.query = vi.fn(async (request: StanzaRequest) => {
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
    expect(readDaemonLedger(daemon).entries).toEqual([
      expect.objectContaining({
        state: 'operator_required',
        mutationEpoch: 0,
        lastMutationOutcome: 'not_attempted'
      })
    ]);
    expect(sentOperations(daemon, 'links')).toHaveLength(0);
  });

  it.each(['acknowledged', 'outcome_unknown'] as const)(
    'keeps an epoch-zero %s operator halt immutable despite strict unlinked readback',
    async (lastMutationOutcome) => {
      const { adapter, daemon } = whatsmeowOnSimulatedWhatsApp({
        ledger: {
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
        }
      });

      await expect(adapter.rearmNeverAttemptedCommunitySubgroupLink(
        'child@g.us',
        'community@g.us'
      ))
        .rejects.toMatchObject({ recoveryDisposition: 'operator_required' });
      expect(sentOperations(daemon, 'links')).toHaveLength(0);
      expect(readDaemonLedger(daemon).entries).toEqual([
        expect.objectContaining({ state: 'operator_required', lastMutationOutcome })
      ]);
    }
  );

  it('keeps a never-attempted operator halt immutable when child metadata conflicts', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp({
      ledger: {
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
      }
    });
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
    expect(sentOperations(daemon, 'links')).toHaveLength(0);
    expect(readDaemonLedger(daemon).entries).toEqual([
      expect.objectContaining({ state: 'operator_required', lastMutationOutcome: 'not_attempted' })
    ]);
  });

  it('never advances a verify-only link after the caller requests unlink', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp();
    socket.communityLinkGroup = vi.fn(async () => undefined);
    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .rejects.toMatchObject({ recoveryDisposition: 'verify_only' });
    expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1);

    await expect(adapter.unlinkCommunityGroup('child@g.us', 'community@g.us'))
      .resolves.toBeUndefined();
    expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1);
    expect(socket.communityUnlinkGroup).not.toHaveBeenCalled();
    expect(sentOperations(daemon, 'unlink')).toHaveLength(0);
    expect(readDaemonLedger(daemon).entries).toEqual([]);
  });

  it('never advances a verify-only unlink after the caller requests link', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp();
    await adapter.linkCommunityGroup('child@g.us', 'community@g.us');
    socket.communityUnlinkGroup = vi.fn(async () => undefined);
    await expect(adapter.unlinkCommunityGroup('child@g.us', 'community@g.us'))
      .rejects.toMatchObject({ recoveryDisposition: 'verify_only' });
    expect(socket.communityUnlinkGroup).toHaveBeenCalledTimes(1);

    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .resolves.toBeUndefined();
    expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1);
    expect(socket.communityUnlinkGroup).toHaveBeenCalledTimes(1);
    expect(sentOperations(daemon, 'links')).toHaveLength(1);
    expect(readDaemonLedger(daemon).entries).toEqual([]);
  });

  it('drops the durable mutation ledger and its cache when the account is unpaired', async () => {
    const harness = whatsmeowOnSimulatedWhatsApp();
    const { adapter, daemon } = harness;
    const firstSocket = harness.socket;
    firstSocket.communityLinkGroup = vi.fn(async () => undefined);
    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .rejects.toMatchObject({ recoveryDisposition: 'verify_only' });
    expect(daemon.state.ledgerPayload).toBeDefined();

    await adapter.unpair();
    expect(daemonLedgerEntries(daemon)).toEqual([]);

    // The same account links again: the daemon is paired and ready on a new session.
    const secondSocket = harness.replaceSession();
    daemon.state.ready = true;
    await deliverDaemonEvent(adapter, { type: 'ready', botWid: BOT_USER_JID });
    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .resolves.toBeUndefined();
    expect(secondSocket.communityLinkGroup).toHaveBeenCalledTimes(1);
  });

  it('requires the parent community list for link success and rejects an explicit different parent', async () => {
    const { adapter, socket } = whatsmeowOnSimulatedWhatsApp();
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
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp();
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

    expect(daemon.sent).toHaveLength(2);
    expect(daemon.sent.every((request) => request.attrs.xmlns === 'w:mex')).toBe(true);
    expect(socket.query).toHaveBeenCalledTimes(2);
  });

  it('waits for a connecting session to become ready before linking once', async () => {
    const harness = whatsmeowOnSimulatedWhatsApp({ ready: false });
    const { adapter, daemon, socket } = harness;

    const linking = adapter.linkCommunityGroup('child@g.us', 'community@g.us');
    void linking.catch(() => undefined);
    await settle();
    expect(socket.communityLinkGroup).not.toHaveBeenCalled();

    daemon.state.ready = true;
    await deliverDaemonEvent(adapter, { type: 'ready', botWid: BOT_USER_JID });
    await expect(linking).resolves.toBeUndefined();
    expect(socket.communityLinkGroup).toHaveBeenCalledTimes(1);
    expect(socket.communityLinkGroup).toHaveBeenCalledWith('child@g.us', 'community@g.us');
  });

  it('keeps pending community operations alive across a reconnectable disconnect', async () => {
    const harness = whatsmeowOnSimulatedWhatsApp({ ready: false });
    const { adapter, daemon } = harness;

    const firstLink = adapter.linkCommunityGroup('child-1@g.us', 'community@g.us');
    const secondLink = adapter.linkCommunityGroup('child-2@g.us', 'community@g.us');
    void firstLink.catch(() => undefined);
    void secondLink.catch(() => undefined);
    await settle();

    await deliverDaemonEvent(adapter, { type: 'disconnected', reason: 'websocket disconnected' });
    await expect(adapter.getTransportStatus()).resolves.toMatchObject({
      components: [expect.objectContaining({
        providerId: 'whatsmeow',
        ready: false
      })]
    });
    const replacementSocket = harness.replaceSession();
    daemon.state.ready = true;
    await deliverDaemonEvent(adapter, { type: 'ready', botWid: BOT_USER_JID });

    await expect(Promise.all([firstLink, secondLink])).resolves.toEqual([undefined, undefined]);
    expect(replacementSocket.communityLinkGroup).toHaveBeenCalledTimes(2);
    expect(replacementSocket.communityLinkGroup).toHaveBeenNthCalledWith(1, 'child-1@g.us', 'community@g.us');
    expect(replacementSocket.communityLinkGroup).toHaveBeenNthCalledWith(2, 'child-2@g.us', 'community@g.us');
  });
  it('starts a new pairing with an empty ledger, as a fresh Baileys auth folder did', async () => {
    const { adapter, daemon, socket } = whatsmeowOnSimulatedWhatsApp();
    socket.communityLinkGroup = vi.fn(async () => undefined);
    await expect(adapter.linkCommunityGroup('child@g.us', 'community@g.us'))
      .rejects.toMatchObject({ recoveryDisposition: 'verify_only' });
    expect(daemonLedgerEntries(daemon)).toHaveLength(1);

    await deliverDaemonEvent(adapter, { type: 'pair_success', botWid: BOT_USER_JID });

    expect(daemonLedgerEntries(daemon)).toEqual([]);
  });

  it('fences queued community operations when the session ends rather than drops', async () => {
    const harness = whatsmeowOnSimulatedWhatsApp({ ready: false });
    const { adapter, daemon } = harness;

    const linking = adapter.linkCommunityGroup('child@g.us', 'community@g.us');
    void linking.catch(() => undefined);
    await settle();

    await deliverDaemonEvent(adapter, { type: 'disconnected', reason: 'logged out from another device' });
    daemon.state.ready = true;
    await deliverDaemonEvent(adapter, { type: 'ready', botWid: BOT_USER_JID });

    await expect(linking).rejects.toThrow('The whatsmeow session changed while it was being opened.');
    expect(harness.socket.communityLinkGroup).not.toHaveBeenCalled();
  });
});
