import { vi, type Mock } from 'vitest';

/**
 * A simulated WhatsApp session for the community tests: `query` answers the w:g2 create,
 * sub_groups, links, unlink and revoke stanzas, and `groupMetadata` answers metadata reads, from
 * one in-memory view of created groups and parent links. The whatsmeow tests answer the daemon's
 * protocol bridge with it (answerWithBaileysStyleSocket in fakeProtocolDaemon.ts). Its shape is the
 * Baileys socket's: the community scenarios ran on Baileys first, and run on whatsmeow since 12-09.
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
 * Builds the simulated session. Pass `socket` to add the session's methods to an existing object.
 * The methods look each other up on the socket when called, so a test that replaces one (say
 * communityLinkGroup) also changes what `query` does for the matching stanza.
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
