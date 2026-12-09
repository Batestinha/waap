import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { vi, type Mock } from 'vitest';

/**
 * A simulated WhatsApp session for the community tests: `query` answers the w:g2 create,
 * sub_groups, links, unlink and revoke stanzas, and `groupMetadata` answers metadata reads, from
 * one in-memory view of created groups and parent links. The Baileys tests wrap it in a fake
 * Baileys module (fakeBaileysModule); the whatsmeow tests answer the daemon's protocol bridge with
 * it (answerWithBaileysStyleSocket in fakeProtocolDaemon.ts).
 */
export interface FakeWhatsAppSocketOptions {
  socketUser?: Record<string, unknown> | undefined;
  groupMetadata?: Record<string, unknown> | undefined;
  candidateCreatorResponse?: {
    jid?: string | undefined;
    lid?: string | undefined;
    phoneNumber?: string | undefined;
    errorCode?: number | undefined;
    addRequest?: { code: string; expiration: string } | undefined;
  } | undefined;
  groupCreateError?: unknown;
}

/** What the simulated WhatsApp holds: the groups it created and each child's parent community. */
export interface FakeWhatsAppSocketState {
  readonly botJid: string;
  readonly linkedParents: Map<string, string>;
  readonly createdGroups: Map<string, Record<string, unknown>>;
  createdGroupCount: number;
}

type FakeStanza = {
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
};

/**
 * A mock the tests may replace with their own vi.fn() and inspect freely, as they did on the Baileys
 * socket (there typed `ReturnType<typeof vi.fn>`).
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export type FakeWhatsAppSocketMock = Mock<(...args: any[]) => any>;

export interface FakeWhatsAppSocket {
  user: Record<string, unknown>;
  generateMessageTag: FakeWhatsAppSocketMock;
  query: FakeWhatsAppSocketMock;
  groupMetadata: FakeWhatsAppSocketMock;
  groupCreate: FakeWhatsAppSocketMock;
  communityCreateGroup: FakeWhatsAppSocketMock;
  communityLinkGroup: FakeWhatsAppSocketMock;
  communityUnlinkGroup: FakeWhatsAppSocketMock;
  communityFetchLinkedGroups: FakeWhatsAppSocketMock;
}

/**
 * Builds the bare simulated session without Baileys' makeWASocket. Pass `socket` to add the
 * session's methods to an existing object (the fake Baileys socket does). The methods look each
 * other up on the socket when called, so a test that replaces one (say communityLinkGroup) also
 * changes what `query` does for the matching stanza.
 */
export function createFakeWhatsAppSocket(
  options: FakeWhatsAppSocketOptions = {},
  socket: Record<string, unknown> = {}
): { socket: FakeWhatsAppSocket; state: FakeWhatsAppSocketState } {
  const state: FakeWhatsAppSocketState = {
    botJid: '351111111111@s.whatsapp.net',
    linkedParents: new Map<string, string>(),
    createdGroups: new Map<string, Record<string, unknown>>(),
    createdGroupCount: 0
  };
  const { botJid, linkedParents, createdGroups } = state;
  Object.assign(socket, {
    user: options.socketUser ?? { id: '351111111111:1@s.whatsapp.net' },
    generateMessageTag: vi.fn(() => `tag-${Date.now()}-${Math.random()}`),
    groupCreate: vi.fn(async (subject: string, participants: string[]) => {
      if (options.groupCreateError !== undefined) {
        throw options.groupCreateError;
      }
      const created = {
        id: `created-${++state.createdGroupCount}@g.us`,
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
    communityFetchLinkedGroups: vi.fn(async (parentCommunityJid: string) => ({
      linkedGroups: [...linkedParents.entries()]
        .filter(([, parentJid]) => parentJid === parentCommunityJid)
        .map(([id]) => ({ id, subject: id }))
    })),
    query: vi.fn(async (request: FakeStanza) => {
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
          id: `12036340000000000${++state.createdGroupCount}@g.us`,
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
    })
  });
  return { socket: socket as unknown as FakeWhatsAppSocket, state };
}

/** The error Baileys throws when WhatsApp answers an IQ with an `<error code>`. */
export function baileysIqRejection(code: number, message: string): Error {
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

export function fakeBaileysModule(
  seenAuthState: Array<{ exists: boolean; registered?: unknown }>,
  options: FakeWhatsAppSocketOptions & {
    connectionUpdates?: unknown[] | unknown[][] | undefined;
    authStateGates?: Array<Promise<void> | undefined> | undefined;
    pairingUpdates?: unknown[] | undefined;
    requestPairingCode?: (phoneNumber: string, requestOptions: unknown, creds: Record<string, unknown>) => Promise<string>;
    fetchLatestWaWebVersion?: () => Promise<{ version: [number, number, number]; isLatest: boolean; error?: unknown }>;
    participantUpdateStatus?: string | undefined;
    participantUpdateResults?: Array<{ status?: string | number | undefined }> | undefined;
    participantUpdateError?: unknown;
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
      const emit = vi.fn((event: string, value: unknown) => {
        for (const listener of listeners.get(event) ?? []) {
          listener(value);
        }
      });
      const socket: Record<string, unknown> = {};
      createFakeWhatsAppSocket(options, socket);
      Object.assign(socket, {
        authState: config.auth,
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
