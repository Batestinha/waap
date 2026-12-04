import { describe, expect, it } from 'vitest';
import { buildGroupParticipantIdentityEvidence } from '../../src/platform/identity/groupParticipantIdentityEvidence';
import {
  BaileysCommunityCandidateCreatedResponseError,
  buildBaileysCommunityCandidateCreateIq,
  parseBaileysCommunityCandidateCreateResponse
} from '../../src/platform/transport/baileysCommunityCandidateCreate';
import { IdentityAddressTestDouble } from '../identityAddressTestDouble';

const creatorPn = '351999000105@s.whatsapp.net';
const creatorLid = '10000000000029@lid';
const creatorEvidence = buildGroupParticipantIdentityEvidence({
  identityId: 'identity:creator',
  canonicalWid: '351999000105@c.us',
  providerTargets: {
    baileys: creatorPn,
    whatsmeow: creatorLid
  },
  correlationWids: [creatorPn, creatorLid]
});
const identityAddresses = new IdentityAddressTestDouble();

describe('Baileys community candidate group-create protocol boundary', () => {
  it('sets hidden visibility in the same request as the parent link', () => {
    const iq = buildBaileysCommunityCandidateCreateIq({
      requestId: 'request', subject: 'Hidden subgroup', createKey: 'key',
      parentCommunityJid: 'community@g.us', creatorEvidence, hidden: true
    });
    expect(iq.content).toEqual([expect.objectContaining({ content: expect.arrayContaining([
      { tag: 'hidden_group', attrs: {} },
      { tag: 'linked_parent', attrs: { jid: 'community@g.us' } }
    ]) })]);
  });

  it('requires approval in the initial subgroup creation when requested', () => {
    const iq = buildBaileysCommunityCandidateCreateIq({ requestId: 'request', subject: 'Managed',
      createKey: 'key', parentCommunityJid: 'community@g.us', creatorEvidence,
      membershipApprovalMode: true });
    expect(iq.content).toEqual([expect.objectContaining({ content: expect.arrayContaining([{
      tag: 'membership_approval_mode', attrs: {}, content: [{ tag: 'group_join', attrs: { state: 'on' } }]
    }]) })]);
  });

  it('builds an exact atomic linked-parent create IQ with the IAS-owned creator PN and privacy token', () => {
    const privacyToken = Uint8Array.from([1, 2, 3, 4]);
    expect(buildBaileysCommunityCandidateCreateIq({
      requestId: 'create-request-1',
      subject: 'Event group',
      createKey: 'create-key-1',
      parentCommunityJid: 'community@g.us',
      creatorEvidence,
      privacyToken
    })).toEqual({
      tag: 'iq',
      attrs: {
        id: 'create-request-1',
        type: 'set',
        xmlns: 'w:g2',
        to: '@g.us'
      },
      content: [{
        tag: 'create',
        attrs: {
          subject: 'Event group',
          key: 'create-key-1'
        },
        content: [
          {
            tag: 'participant',
            attrs: { jid: creatorPn },
            content: [{
              tag: 'privacy',
              attrs: {},
              content: Buffer.from(privacyToken)
            }]
          },
          {
            tag: 'linked_parent',
            attrs: { jid: 'community@g.us' }
          }
        ]
      }]
    });
  });

  it('omits rather than fabricates privacy-token content when IAS has no token evidence', () => {
    expect(buildBaileysCommunityCandidateCreateIq({
      requestId: 'create-request-1',
      subject: 'Event group',
      createKey: 'create-key-1',
      parentCommunityJid: 'community@g.us',
      creatorEvidence
    })).toMatchObject({
      content: [{
        content: [
          {
            tag: 'participant',
            attrs: { jid: creatorPn }
          },
          {
            tag: 'linked_parent',
            attrs: { jid: 'community@g.us' }
          }
        ]
      }]
    });
    const request = buildBaileysCommunityCandidateCreateIq({
      requestId: 'create-request-1',
      subject: 'Event group',
      createKey: 'create-key-1',
      parentCommunityJid: 'community@g.us',
      creatorEvidence
    });
    expect((request.content as Array<{ content: unknown }>)[0]!.content).toEqual([
      {
        tag: 'participant',
        attrs: { jid: creatorPn }
      },
      {
        tag: 'linked_parent',
        attrs: { jid: 'community@g.us' }
      }
    ]);
  });

  it('rejects an invalid parent before building a create IQ', () => {
    expect(() => buildBaileysCommunityCandidateCreateIq({
      requestId: 'create-request-1',
      subject: 'Event group',
      createKey: 'create-key-1',
      parentCommunityJid: 'not-a-community',
      creatorEvidence
    })).toThrow('parent community JID must be an exact WhatsApp group JID');
  });

  it('correlates an accepted LID creator row exclusively through IAS evidence', () => {
    const result = parseBaileysCommunityCandidateCreateResponse(
      identityAddresses,
      createResponse({
        participantRows: [
          { tag: 'participant', attrs: { jid: '351900000000@s.whatsapp.net', type: 'superadmin' } },
          {
            tag: 'participant',
            attrs: {
              jid: `${creatorLid.split('@')[0]}:17@lid`,
              phone_number: creatorPn
            }
          }
        ]
      }),
      expected()
    );

    expect(result).toEqual({
      groupJid: '120363400000000001@g.us',
      subject: 'Event group',
      creatorOutcome: {
        identityId: creatorEvidence.identityId,
        evidenceDigest: creatorEvidence.evidenceDigest,
        requestedJid: creatorPn,
        acceptedAtCreation: true,
        observation: {
          jid: creatorLid,
          phoneNumber: creatorPn
        },
        errorCode: null,
        invite: null,
        addRequest: null
      }
    });
  });

  it('ignores unrelated well-formed IQ siblings and expanded group metadata', () => {
    const group = createGroupNode(
      { future_group_attribute: 'opaque' },
      [{ tag: 'participant', attrs: { jid: creatorPn } }]
    );
    group.content.push({
      tag: 'provider_extension',
      attrs: { version: '2' },
      content: [{ tag: 'opaque', attrs: { value: 'preserved-by-provider' } }]
    });
    expect(parseBaileysCommunityCandidateCreateResponse(identityAddresses, {
      tag: 'iq',
      attrs: { id: 'create-request-1', type: 'result', from: '@g.us' },
      content: [
        { tag: 'server_diagnostics', attrs: { trace: 'opaque' } },
        group,
        { tag: 'tokens', attrs: {}, content: [{ tag: 'token', attrs: { type: 'opaque' } }] }
      ]
    }, expected())).toMatchObject({
      groupJid: '120363400000000001@g.us',
      creatorOutcome: { acceptedAtCreation: true }
    });
  });

  it('ignores unrelated well-formed participant and invite expansion metadata', () => {
    const result = parseBaileysCommunityCandidateCreateResponse(
      identityAddresses,
      createResponse({
        participantRows: [{
          tag: 'participant',
          attrs: {
            jid: creatorLid,
            phone_number: creatorPn,
            error: '403',
            future_participant_attribute: 'opaque'
          },
          content: [{
            tag: 'provider_extension',
            attrs: { version: '2' },
            content: [{ tag: 'opaque', attrs: { value: 'participant-extension' } }]
          }, {
            tag: 'add_request',
            attrs: {
              code: 'creator-invite-code',
              expiration: '1786500000',
              future_invite_attribute: 'opaque'
            },
            content: [{ tag: 'provider_extension', attrs: { version: '3' } }]
          }]
        }]
      }),
      expected()
    );

    expect(result.creatorOutcome).toMatchObject({
      acceptedAtCreation: false,
      errorCode: 403,
      addRequest: {
        code: 'creator-invite-code',
        expiration: '1786500000'
      }
    });
  });

  it('preserves a creator rejection and its add_request evidence', () => {
    const result = parseBaileysCommunityCandidateCreateResponse(
      identityAddresses,
      createResponse({
        participantRows: [{
          tag: 'participant',
          attrs: { jid: creatorLid, phone_number: creatorPn, error: '403' },
          content: [{
            tag: 'add_request',
            attrs: { code: 'creator-invite-code', expiration: '1786500000' }
          }]
        }]
      }),
      expected()
    );

    expect(result.creatorOutcome).toMatchObject({
      acceptedAtCreation: false,
      observation: { jid: creatorLid, phoneNumber: creatorPn },
      errorCode: 403,
      invite: null,
      addRequest: {
        code: 'creator-invite-code',
        expiration: '1786500000'
      }
    });
  });

  it('preserves raw invite attributes without treating an invite as acceptance', () => {
    const result = parseBaileysCommunityCandidateCreateResponse(
      identityAddresses,
      createResponse({
        participantRows: [{
          tag: 'participant',
          attrs: {
            jid: creatorPn,
            lid: creatorLid,
            error: '403',
            invite_code: 'invite-v4-code',
            invite_code_exp: '1786500000'
          }
        }]
      }),
      expected()
    );

    expect(result.creatorOutcome).toMatchObject({
      acceptedAtCreation: false,
      observation: { jid: creatorPn, lid: creatorLid },
      errorCode: 403,
      invite: { code: 'invite-v4-code', expiration: '1786500000' },
      addRequest: null
    });
  });

  it('makes an omitted creator row explicit instead of inferring acceptance from group creation', () => {
    const result = parseBaileysCommunityCandidateCreateResponse(
      identityAddresses,
      createResponse({
        participantRows: [{
          tag: 'participant',
          attrs: { jid: '351900000000@s.whatsapp.net', type: 'superadmin' }
        }]
      }),
      expected()
    );

    expect(result.creatorOutcome).toMatchObject({
      acceptedAtCreation: false,
      observation: null,
      errorCode: null,
      invite: null,
      addRequest: null
    });
  });

  it('rejects a creator row whose provider aliases contradict IAS evidence', () => {
    const failure = parseFailure(createResponse({
      participantRows: [{
        tag: 'participant',
        attrs: {
          jid: creatorLid,
          phone_number: '351999999999@s.whatsapp.net'
        }
      }]
    }));

    expect(failure).toBeInstanceOf(BaileysCommunityCandidateCreatedResponseError);
    expect(failure).toMatchObject({
      created: {
        groupJid: '120363400000000001@g.us',
        subject: 'Event group'
      },
      message: expect.stringMatching(/contradicts the other authoritative aliases/)
    });
  });

  it('preserves the exact created envelope when a sibling is malformed', () => {
    const failure = parseFailure({
      tag: 'iq',
      attrs: { id: 'create-request-1', type: 'result', from: '@g.us' },
      content: [createGroupNode(), { tag: 'provider_extension', attrs: { version: 2 } }]
    });

    expect(failure).toBeInstanceOf(BaileysCommunityCandidateCreatedResponseError);
    expect(failure).toMatchObject({
      created: {
        groupJid: '120363400000000001@g.us',
        subject: 'Event group'
      },
      message: expect.stringContaining('malformed attributes')
    });
  });

  it('rejects invite evidence that contradicts an accepted creator status', () => {
    const failure = parseFailure(createResponse({
      participantRows: [{
        tag: 'participant',
        attrs: {
          jid: creatorPn,
          error: '200',
          invite_code: 'impossible-invite-code',
          invite_code_exp: '1786500000'
        }
      }]
    }));

    expect(failure).toBeInstanceOf(BaileysCommunityCandidateCreatedResponseError);
    expect(failure).toMatchObject({
      created: {
        groupJid: '120363400000000001@g.us',
        subject: 'Event group'
      },
      message: expect.stringMatching(/privacy-rejection status 403/)
    });
  });

  it.each([
    ['wrong request id', createResponse({ responseAttrs: { id: 'other-request' } })],
    ['wrong sender', createResponse({ responseAttrs: { from: '120363400000000099@g.us' } })],
    ['malformed group JID', createResponse({ groupAttrs: { id: 'not-a-group' } })],
    ['duplicate group rows', {
      tag: 'iq',
      attrs: { id: 'create-request-1', type: 'result', from: '@g.us' },
      content: [createGroupNode(), createGroupNode()]
    }]
  ])('rejects a strict response with %s', (_label, response) => {
    expect(() => parseBaileysCommunityCandidateCreateResponse(
      identityAddresses,
      response,
      expected()
    )).toThrow();
  });

});

function expected() {
  return {
    requestId: 'create-request-1',
    subject: 'Event group',
    creatorEvidence
  };
}

function parseFailure(response: unknown): unknown {
  try {
    parseBaileysCommunityCandidateCreateResponse(
      identityAddresses,
      response,
      expected()
    );
  } catch (error) {
    return error;
  }
  throw new Error('Expected the community candidate response parser to fail.');
}

function createResponse(input: {
  responseAttrs?: Record<string, string>;
  groupAttrs?: Record<string, string>;
  participantRows?: Array<{
    tag: string;
    attrs: Record<string, string>;
    content?: unknown[];
  }>;
} = {}) {
  return {
    tag: 'iq',
    attrs: {
      id: 'create-request-1',
      type: 'result',
      from: '@g.us',
      ...input.responseAttrs
    },
    content: [createGroupNode(input.groupAttrs, input.participantRows)]
  };
}

function createGroupNode(
  attrs: Record<string, string> = {},
  participantRows: Array<{
    tag: string;
    attrs: Record<string, string>;
    content?: unknown[];
  }> = []
) {
  return {
    tag: 'group',
    attrs: {
      id: '120363400000000001',
      subject: 'Event group',
      creator: '351900000000@s.whatsapp.net',
      creation: '1786400000',
      size: String(participantRows.length + 1),
      ...attrs
    },
    content: participantRows
  };
}
