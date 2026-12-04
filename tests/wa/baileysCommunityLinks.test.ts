import { describe, expect, it, vi } from 'vitest';
import { buildGroupParticipantIdentityEvidence } from '../../src/platform/identity/groupParticipantIdentityEvidence';
import { IdentityAddressTestDouble } from '../identityAddressTestDouble';
import {
  BaileysCommunityLinkPreconditionError,
  BaileysCommunityMutationRowError,
  buildBaileysCommunityMutationIq,
  buildBaileysCommunityLinkedGroupsReadIq,
  buildBaileysPendingInviteV4ClearIq,
  clearBaileysPendingInviteV4ForParticipants,
  fetchBaileysCommunityLinkedGroupJids,
  mutateBaileysCommunityGroup,
  parseBaileysCommunityMutationResponse,
  parseBaileysCommunityLinkedGroupsReadResponse,
  parseBaileysPendingInviteV4ClearResponse,
  probeBaileysCommunityLinkReadiness,
  assertBaileysCommunityLinkReadiness,
  assertBaileysCommunitySubgroupCandidateParentReadiness
} from '../../src/platform/transport/baileysCommunityLinks';

const childJid = '120363400000000001@g.us';
const parentJid = '120363400000000002@g.us';
const botJid = '351900000000@s.whatsapp.net';
const identityAddresses = new IdentityAddressTestDouble([{
  wid: botJid,
  identityId: 'identity:connected-bot'
}]);

function participantEvidence(
  identityId: string,
  phoneWid: string,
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

describe('Baileys community link protocol boundary', () => {
  it('owns the exact correlated sub_groups read without rc13 metadata duplication', async () => {
    const query = vi.fn(async (request: ReturnType<typeof buildBaileysCommunityLinkedGroupsReadIq>) => ({
      tag: 'iq',
      attrs: { id: request.attrs.id, type: 'result', from: parentJid },
      content: [{
        tag: 'sub_groups',
        attrs: {},
        content: [{
          tag: 'group',
          attrs: {
            id: childJid.replace(/@g\.us$/, ''),
            subject: 'Event',
            creation: '1786200000',
            creator: botJid,
            size: '4'
          }
        }]
      }]
    }));

    await expect(fetchBaileysCommunityLinkedGroupJids({
      generateMessageTag: () => 'request-read-1',
      query
    } as never, parentJid)).resolves.toEqual({
      parentCommunityJid: parentJid,
      linkedGroupJids: [childJid]
    });
    expect(query).toHaveBeenCalledWith({
      tag: 'iq',
      attrs: {
        id: 'request-read-1',
        type: 'get',
        xmlns: 'w:g2',
        to: parentJid
      },
      content: [{ tag: 'sub_groups', attrs: {} }]
    });
  });

  it('projects linked membership from the exact group row while ignoring expansion metadata', () => {
    const response = {
      tag: 'iq',
      attrs: { id: 'request-read-expanded', type: 'result', from: parentJid },
      content: [{
        tag: 'sub_groups',
        attrs: {},
        content: [{
          tag: 'group',
          attrs: {
            id: childJid.replace(/@g\.us$/, ''),
            subject: 'Event',
            creation: '1786200000',
            creator: botJid,
            size: '4'
          },
          content: [{
            tag: 'default_sub_group',
            attrs: {}
          }, {
            tag: 'participant',
            attrs: { jid: botJid, type: 'superadmin' }
          }, {
            tag: 'provider_extension',
            attrs: { version: '1' },
            content: [{ tag: 'opaque', attrs: {} }]
          }]
        }]
      }]
    };

    expect(parseBaileysCommunityLinkedGroupsReadResponse(response, {
      requestId: 'request-read-expanded',
      parentCommunityJid: parentJid
    })).toEqual({
      parentCommunityJid: parentJid,
      linkedGroupJids: [childJid]
    });
  });

  it.each([
    ['wrong sender', { from: '120363400000000099@g.us' }, [{ tag: 'group', attrs: { id: childJid.replace(/@g\.us$/, '') } }]],
    ['missing sub_groups', {}, undefined],
    ['unknown group metadata', {}, [{ tag: 'group', attrs: { id: childJid.replace(/@g\.us$/, ''), mystery: '1' } }]],
    ['duplicate group', {}, [
      { tag: 'group', attrs: { id: childJid.replace(/@g\.us$/, '') } },
      { tag: 'group', attrs: { id: childJid.replace(/@g\.us$/, '') } }
    ]]
  ])('rejects a linked-groups read with %s', (_label, responseAttrs, rows) => {
    const response = {
      tag: 'iq',
      attrs: {
        id: 'request-read-1',
        type: 'result',
        from: parentJid,
        ...responseAttrs
      },
      ...(rows ? {
        content: [{ tag: 'sub_groups', attrs: {}, content: rows }]
      } : {})
    };
    expect(() => parseBaileysCommunityLinkedGroupsReadResponse(response, {
      requestId: 'request-read-1',
      parentCommunityJid: parentJid
    })).toThrow();
  });

  it('builds the exact community-link IQ and parses its correlated semantic row', async () => {
    const query = vi.fn(async (request: ReturnType<typeof buildBaileysCommunityMutationIq>) => ({
      tag: 'iq',
      attrs: { id: request.attrs.id, type: 'result', from: parentJid },
      content: [{
        tag: 'links',
        attrs: {},
        content: [{
          tag: 'link',
          attrs: { link_type: 'sub_group' },
          content: [{ tag: 'group', attrs: { jid: childJid } }]
        }]
      }]
    }));
    const result = await mutateBaileysCommunityGroup({
      generateMessageTag: () => 'request-1',
      query
    } as never, 'link', childJid, parentJid);

    expect(query).toHaveBeenCalledWith({
      tag: 'iq',
      attrs: {
        id: 'request-1',
        type: 'set',
        xmlns: 'w:g2',
        to: parentJid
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
    });
    expect(result).toEqual({
      operation: 'link',
      childGroupJid: childJid,
      parentCommunityJid: parentJid,
      participantFailures: []
    });
  });

  it('places the hidden marker on the group being attached', () => {
    const iq = buildBaileysCommunityMutationIq({
      requestId: 'link-1', childGroupJid: childJid, parentCommunityJid: parentJid, operation: 'link', hidden: true
    });
    expect(iq.content).toEqual([{ tag: 'links', attrs: {}, content: [{
      tag: 'link', attrs: { link_type: 'sub_group' },
      content: [{ tag: 'group', attrs: { jid: childJid }, content: [{ tag: 'hidden_group', attrs: {} }] }]
    }] }]);
  });

  it('preserves exact participant-transfer error 403 without negating group-row success', () => {
    expect(parseBaileysCommunityMutationResponse(linkResponse({
      children: [{
        tag: 'participant',
        attrs: { jid: '351911111111@s.whatsapp.net', error: '403' }
      }]
    }), linkExpected())).toMatchObject({
      participantFailures: [{ jid: '351911111111@s.whatsapp.net', errorCode: 403 }]
    });
  });

  it.each([400, 429, 433])('classifies nested group-row error %s even though the outer IQ is result', (statusCode) => {
    expect(() => parseBaileysCommunityMutationResponse(
      linkResponse({ groupAttrs: { jid: childJid, error: String(statusCode) } }),
      linkExpected()
    )).toThrow(BaileysCommunityMutationRowError);
    try {
      parseBaileysCommunityMutationResponse(
        linkResponse({ groupAttrs: { jid: childJid, error: String(statusCode) } }),
        linkExpected()
      );
    } catch (error) {
      expect(error).toMatchObject({
        operation: 'link',
        childGroupJid: childJid,
        parentCommunityJid: parentJid,
        statusCode
      });
    }
  });

  it('preserves a participant-row 429 as structured mutation evidence', () => {
    expect(() => parseBaileysCommunityMutationResponse(linkResponse({
      children: [{
        tag: 'participant',
        attrs: { jid: '351911111111@s.whatsapp.net', error: '429' }
      }]
    }), linkExpected())).toThrow(BaileysCommunityMutationRowError);
    try {
      parseBaileysCommunityMutationResponse(linkResponse({
        children: [{
          tag: 'participant',
          attrs: { jid: '351911111111@s.whatsapp.net', error: '429' }
        }]
      }), linkExpected());
    } catch (error) {
      expect(error).toMatchObject({
        statusCode: 429,
        scope: 'participant',
        participantJid: '351911111111@s.whatsapp.net'
      });
    }
  });

  it.each([
    ['empty semantic payload', { tag: 'iq', attrs: { id: 'request-1', type: 'result', from: parentJid } }],
    ['wrong response sender', linkResponse({ responseFrom: '120363400000000099@g.us' })],
    ['wrong child row', linkResponse({ groupAttrs: { jid: '120363400000000099@g.us' } })],
    ['unknown group error', linkResponse({ groupAttrs: { jid: childJid, error: '599' } })],
    ['unknown participant error', linkResponse({ children: [{
      tag: 'participant',
      attrs: { jid: '351911111111@s.whatsapp.net', error: '404' }
    }] })]
  ])('rejects %s as an unknown semantic outcome', (_label, response) => {
    expect(() => parseBaileysCommunityMutationResponse(response, linkExpected())).toThrow();
  });

  it('accepts schema-known unlink orphan cleanup metadata', () => {
    expect(parseBaileysCommunityMutationResponse({
      tag: 'iq',
      attrs: { id: 'request-1', type: 'result', from: parentJid },
      content: [{
        tag: 'unlink',
        attrs: { unlink_type: 'sub_group' },
        content: [{
          tag: 'group',
          attrs: { jid: childJid, remove_orphaned_members: 'true' }
        }]
      }]
    }, {
      ...linkExpected(),
      operation: 'unlink'
    })).toMatchObject({ operation: 'unlink', participantFailures: [] });
  });
});

describe('Baileys pending invite-v4 correction boundary', () => {
  it('builds a targeted revoke IQ for exact persisted PN and LID invite evidence', () => {
    expect(buildBaileysPendingInviteV4ClearIq({
      requestId: 'request-2',
      childGroupJid: childJid,
      participantJids: ['351911111111@s.whatsapp.net', '10000000000029@lid']
    })).toEqual({
      tag: 'iq',
      attrs: { id: 'request-2', type: 'set', xmlns: 'w:g2', to: childJid },
      content: [{
        tag: 'revoke',
        attrs: {},
        content: [
          { tag: 'participant', attrs: { jid: '10000000000029@lid' } },
          { tag: 'participant', attrs: { jid: '351911111111@s.whatsapp.net' } }
        ]
      }]
    });
  });

  it('correlates an LID row by authoritative phone_number and accepts row 404 as absent', () => {
    const first = participantEvidence(
      'first-id',
      '351911111111@s.whatsapp.net',
      '10000000000029@lid'
    );
    const second = participantEvidence(
      'second-id',
      '351922222222@s.whatsapp.net',
      '94467279667268@lid'
    );
    expect(parseBaileysPendingInviteV4ClearResponse(identityAddresses, {
      tag: 'iq',
      attrs: { id: 'request-2', type: 'result', from: childJid },
      content: [{
        tag: 'revoke',
        attrs: {},
        content: [
          {
            tag: 'participant',
            attrs: {
              jid: '10000000000029@lid',
              phone_number: '351911111111@s.whatsapp.net',
              username: 'test-user'
            }
          },
          {
            tag: 'participant',
            attrs: { jid: '94467279667268@lid', error: '404' }
          }
        ]
      }]
    }, {
      requestId: 'request-2',
      childGroupJid: childJid,
      targets: [
        { participantEvidence: first, requestedJid: '351911111111@s.whatsapp.net' },
        { participantEvidence: second, requestedJid: '94467279667268@lid' }
      ]
    })).toEqual({
      childGroupJid: childJid,
      participants: [
        {
          identityId: 'first-id',
          requestedJid: '351911111111@s.whatsapp.net',
          observed: {
            jid: '10000000000029@lid',
            phoneNumber: '351911111111@s.whatsapp.net'
          },
          status: 'revoked'
        },
        {
          identityId: 'second-id',
          requestedJid: '94467279667268@lid',
          observed: { jid: '94467279667268@lid' },
          status: 'already_absent'
        }
      ]
    });
  });

  it('uses the raw query response rather than assuming revoke success', async () => {
    const query = vi.fn(async () => ({
      tag: 'iq',
      attrs: { id: 'request-3', type: 'result', from: childJid },
      content: [{
        tag: 'revoke',
        attrs: {},
        content: [{ tag: 'participant', attrs: { jid: '351911111111@s.whatsapp.net' } }]
      }]
    }));
    await expect(clearBaileysPendingInviteV4ForParticipants(identityAddresses, {
      generateMessageTag: () => 'request-3',
      query
    } as never, childJid, [participantEvidence('creator-id', '351911111111@s.whatsapp.net')]))
      .resolves.toMatchObject({
      participants: [{ status: 'revoked' }]
    });
  });
});

describe('Baileys community-link read-only preflight', () => {
  it('proves the exact parent community and bot administration before candidate creation', async () => {
    const socket = probeSocket();
    await expect(assertBaileysCommunitySubgroupCandidateParentReadiness(
      identityAddresses,
      socket as never,
      parentJid
    )).resolves.toMatchObject({
      readyForCreation: true,
      parent: {
        observedJid: parentJid,
        isCommunity: true,
        botIsAdmin: true
      }
    });
    expect(socket.groupMetadata).toHaveBeenCalledTimes(1);
    expect(socket.groupMetadata).toHaveBeenCalledWith(parentJid);
  });

  it('blocks linking when fresh same-socket metadata omits a required participant without inventing V4 state', async () => {
    const socket = probeSocket();
    const result = await probeBaileysCommunityLinkReadiness(
      identityAddresses,
      socket as never,
      childJid,
      parentJid,
      [participantEvidence('creator-id', '351911111111@s.whatsapp.net')]
    );

    expect(result).toMatchObject({
      readyForMutation: false,
      blockers: [{
        code: 'required_participant_missing',
        message: expect.stringContaining('351911111111@s.whatsapp.net')
      }],
      child: {
        observedJid: childJid,
        botIsAdmin: true,
        botIsSuperAdmin: false
      },
      parent: {
        observedJid: parentJid,
        isCommunity: true,
        botIsAdmin: true
      },
      missingExpectedParticipantIdentityIds: ['creator-id'],
      pendingInviteV4: {
        serverQueryable: false,
        source: 'client_store_only'
      }
    });
    expect(socket.groupMetadata.mock.calls.map(([jid]) => jid)).toEqual([childJid, parentJid]);
  });

  it('does not require creator/superadmin when the connected account is an admin', async () => {
    await expect(assertBaileysCommunityLinkReadiness(
      identityAddresses,
      probeSocket() as never,
      childJid,
      parentJid
    )).resolves.toMatchObject({ readyForMutation: true });
  });

  it('fails closed before mutation when the parent is not a community', async () => {
    const socket = probeSocket({ parentIsCommunity: false });
    const probe = await probeBaileysCommunityLinkReadiness(identityAddresses, socket as never, childJid, parentJid);
    expect(probe).toMatchObject({
      readyForMutation: false,
      blockers: [expect.objectContaining({ code: 'parent_not_community' })]
    });
    await expect(assertBaileysCommunityLinkReadiness(
      identityAddresses,
      socket as never,
      childJid,
      parentJid
    )).rejects.toBeInstanceOf(BaileysCommunityLinkPreconditionError);
  });
});

function linkExpected() {
  return {
    requestId: 'request-1',
    operation: 'link' as const,
    childGroupJid: childJid,
    parentCommunityJid: parentJid
  };
}

function linkResponse(input: {
  responseFrom?: string;
  groupAttrs?: Record<string, string>;
  children?: unknown[];
} = {}) {
  return {
    tag: 'iq',
    attrs: {
      id: 'request-1',
      type: 'result',
      from: input.responseFrom ?? parentJid
    },
    content: [{
      tag: 'links',
      attrs: {},
      content: [{
        tag: 'link',
        attrs: { link_type: 'sub_group' },
        content: [{
          tag: 'group',
          attrs: input.groupAttrs ?? { jid: childJid },
          ...(input.children ? { content: input.children } : {})
        }]
      }]
    }]
  };
}

function probeSocket(options: { parentIsCommunity?: boolean } = {}) {
  return {
    user: { id: `${botJid.split('@')[0]}:4@s.whatsapp.net` },
    groupMetadata: vi.fn(async (jid: string) => jid === childJid
      ? {
          id: childJid,
          subject: 'Event',
          owner: '351922222222@s.whatsapp.net',
          participants: [{ id: botJid, admin: 'admin' }]
        }
      : {
          id: parentJid,
          subject: 'Community',
          owner: '351922222222@s.whatsapp.net',
          isCommunity: options.parentIsCommunity ?? true,
          participants: [{ id: botJid, admin: 'admin' }]
        })
  };
}
