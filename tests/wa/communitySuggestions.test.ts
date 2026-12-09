import type { ProtocolNode as BinaryNode } from '../../src/platform/transport/protocol/protocolNode';
import { describe, expect, it, vi } from 'vitest';
import {
  BAILEYS_QUERY_SUGGESTED_GROUPS_ID,
  buildCommunityGroupSuggestionsMexIq,
  buildRejectCommunityGroupSuggestionIq,
  listCommunityGroupSuggestions,
  mutateCommunitySuggestion,
  parseCommunityGroupSuggestionsMexResponse,
  parseRejectCommunityGroupSuggestionResponse,
  rejectCommunityGroupSuggestion
} from '../../src/platform/transport/protocol/communitySuggestions';
import type { CommunityGroupSuggestion } from '../../src/platform/transport/transportTypes';
import { TransportRateLimitError } from '../../src/platform/transport/transportErrors';

const communityJid = '120363000000000005@g.us';
const childGroupJid = '120363000000000009@g.us';
const joinedSubgroupHintJid = '120363411345804281@g.us';
const creatorJid = '120363952630421@lid';
const creatorPnJid = '351999000101@s.whatsapp.net';

describe('Community group suggestion feature gap', () => {
  it('reads the provisional JID and creator from the native new-subgroup receipt', async () => {
    const query = vi.fn(async (request: BinaryNode): Promise<BinaryNode> => ({
      tag: 'iq', attrs: { id: requestId(request), type: 'result' },
      content: [{ tag: 'sub_group_suggestion', attrs: { jid: childGroupJid, creator: creatorJid, creation: '1760000000' } }]
    }));
    expect(await mutateCommunitySuggestion({ providerId: 'whatsmeow' as const, generateMessageTag: () => 'suggest-1', query }, communityJid, joinedSubgroupHintJid, {
      kind: 'submit-new', title: 'Hidden subgroup', hidden: true
    })).toEqual({ status: 'submitted', childGroupJid });
    expect(query.mock.calls[0]?.[0].content).toEqual([{ tag: 'sub_group_suggestion', attrs: {}, content: [
      { tag: 'subject', attrs: {}, content: Buffer.from('Hidden subgroup') },
      { tag: 'hidden_group', attrs: {} }
    ] }]);
  });

  it('enumerates a community with the exact QuerySuggestedGroups MEX shape and joined subgroup hint', async () => {
    const query = vi.fn(async (request: BinaryNode) => mexResponse(requestId(request), [
      suggestionNode(childGroupJid, creatorJid, 'Same display title'),
      suggestionNode('120363411345804280@g.us', '120363952630422@lid', 'Same display title')
    ]));
    const suggestions = await listCommunityGroupSuggestions({
      providerId: 'whatsmeow' as const, generateMessageTag: () => 'mex-1',
      query
    }, communityJid, joinedSubgroupHintJid);

    expect(query).toHaveBeenCalledOnce();
    const request = query.mock.calls[0]?.[0];
    expect(request).toEqual(buildCommunityGroupSuggestionsMexIq({
      requestId: 'mex-1',
      communityJid,
      joinedSubgroupHintJid
    }));
    expect(request?.attrs).toEqual({
      id: 'mex-1',
      type: 'get',
      to: '@s.whatsapp.net',
      xmlns: 'w:mex'
    });
    const requestPayload = JSON.parse(Buffer.from(
      (request?.content as BinaryNode[])[0]?.content as Uint8Array
    ).toString('utf8')) as { variables: Record<string, unknown> };
    expect(requestPayload).toEqual({
      variables: {
        group_id: communityJid,
        query_context: 'INTERACTIVE',
        sub_group_hint_id: joinedSubgroupHintJid
      }
    });
    expect(suggestions).toEqual([
      { communityJid, childGroupJid, creatorJid },
      {
        communityJid,
        childGroupJid: '120363411345804280@g.us',
        creatorJid: '120363952630422@lid'
      }
    ]);
    expect(suggestions.every((suggestion) => !('title' in suggestion))).toBe(true);
  });

  it('fails closed when a MEX edge omits an identity field', () => {
    expect(() => parseCommunityGroupSuggestionsMexResponse(mexResponse('mex-1', [{
      id: childGroupJid,
      creator: {},
      is_existing_group: true
    }]), {
      requestId: 'mex-1',
      communityJid
    })).toThrow(/creator\.id must be a non-empty string/i);
  });

  it('requires an exact joined subgroup hint before sending the MEX query', async () => {
    const query = vi.fn();
    await expect(listCommunityGroupSuggestions({
      providerId: 'whatsmeow' as const, generateMessageTag: () => 'mex-1',
      query
    }, communityJid, 'not-a-group')).rejects.toThrow(/joinedSubgroupHintJid.*exact.*WhatsApp JID/i);
    expect(query).not.toHaveBeenCalled();
  });

  it('rejects the parent community itself as the joined subgroup hint', async () => {
    const query = vi.fn();
    await expect(listCommunityGroupSuggestions({
      providerId: 'whatsmeow' as const, generateMessageTag: () => 'mex-1',
      query
    }, communityJid, communityJid)).rejects.toThrow(/joined child group, not the parent community/i);
    expect(query).not.toHaveBeenCalled();
  });

  it('fails closed when the MEX response parent does not match the requested community', () => {
    expect(() => parseCommunityGroupSuggestionsMexResponse(mexResponse(
      'mex-1',
      [suggestionNode(childGroupJid, creatorJid)],
      '120363409514566999@g.us'
    ), {
      requestId: 'mex-1',
      communityJid
    })).toThrow(/different community JID/i);
  });

  it('requires the pinned community discriminator before treating the list as authoritative', () => {
    expect(() => parseCommunityGroupSuggestionsMexResponse(mexResponse(
      'mex-1',
      [],
      communityJid,
      {},
      false
    ), {
      requestId: 'mex-1',
      communityJid
    })).toThrow(/did not return a community group/i);
  });

  it('fails closed when the response exposes pagination metadata', () => {
    expect(() => parseCommunityGroupSuggestionsMexResponse(mexResponse(
      'mex-1',
      [suggestionNode(childGroupJid, creatorJid)],
      communityJid,
      { page_info: { has_next_page: true } }
    ), {
      requestId: 'mex-1',
      communityJid
    })).toThrow(/pagination\/count field page_info.*completeness is not proven/i);
  });

  it('fails closed when the response exposes count metadata even when it matches the returned edges', () => {
    expect(() => parseCommunityGroupSuggestionsMexResponse(mexResponse(
      'mex-1',
      [suggestionNode(childGroupJid, creatorJid)],
      communityJid,
      { total_count: 1 }
    ), {
      requestId: 'mex-1',
      communityJid
    })).toThrow(/pagination\/count field total_count.*completeness is not proven/i);
  });

  it('sends the exact w:g2 reject tuple including optional creator PN', async () => {
    const suggestion: CommunityGroupSuggestion = {
      communityJid,
      childGroupJid,
      creatorJid,
      creatorPnJid
    };
    let requestCount = 0;
    const query = vi.fn(async (request: BinaryNode) => {
      requestCount += 1;
      return requestCount === 1
        ? mexResponse(requestId(request), [suggestionNode(childGroupJid, creatorJid)])
        : rejectionResponse(requestId(request), suggestion);
    });

    await expect(rejectCommunityGroupSuggestion({
      providerId: 'whatsmeow' as const, generateMessageTag: vi.fn()
        .mockReturnValueOnce('mex-1')
        .mockReturnValueOnce('reject-2'),
      query
    }, suggestion, joinedSubgroupHintJid)).resolves.toEqual({ status: 'rejected' });

    expect(query).toHaveBeenCalledTimes(2);
    expect(query.mock.calls[1]?.[0]).toEqual(buildRejectCommunityGroupSuggestionIq({
      requestId: 'reject-2',
      suggestion
    }));
    expect(query.mock.calls[1]?.[0]).toEqual({
      tag: 'iq',
      attrs: {
        id: 'reject-2',
        type: 'set',
        xmlns: 'w:g2',
        to: communityJid
      },
      content: [{
        tag: 'sub_group_suggestions_action',
        attrs: {},
        content: [{
          tag: 'reject',
          attrs: {},
          content: [{
            tag: 'sub_group_suggestion',
            attrs: {
              creator: creatorJid,
              jid: childGroupJid,
              creator_pn: creatorPnJid
            }
          }]
        }]
      }]
    });
  });

  it('is idempotent when strict readback proves the exact suggestion is already absent', async () => {
    const query = vi.fn(async (request: BinaryNode) => mexResponse(requestId(request), []));

    await expect(rejectCommunityGroupSuggestion({
      providerId: 'whatsmeow' as const, generateMessageTag: () => 'mex-1',
      query
    }, { communityJid, childGroupJid, creatorJid }, joinedSubgroupHintJid))
      .resolves.toEqual({ status: 'already-absent' });

    expect(query).toHaveBeenCalledOnce();
    expect(query.mock.calls[0]?.[0].attrs.xmlns).toBe('w:mex');
  });

  it('accepts the relay error=404 not-found marker only when a second strict readback proves absence', async () => {
    const suggestion = { communityJid, childGroupJid, creatorJid };
    let requestCount = 0;
    const query = vi.fn(async (request: BinaryNode) => {
      requestCount += 1;
      if (requestCount === 1) {
        return mexResponse(requestId(request), [suggestionNode(childGroupJid, creatorJid)]);
      }
      if (requestCount === 2) {
        return rejectionResponse(requestId(request), suggestion, true);
      }
      return mexResponse(requestId(request), []);
    });

    await expect(rejectCommunityGroupSuggestion({
      providerId: 'whatsmeow' as const, generateMessageTag: vi.fn()
        .mockReturnValueOnce('mex-1')
        .mockReturnValueOnce('reject-2')
        .mockReturnValueOnce('mex-3'),
      query
    }, suggestion, joinedSubgroupHintJid)).resolves.toEqual({ status: 'already-absent' });
    expect(query).toHaveBeenCalledTimes(3);
  });

  it('preserves a rejection result-row 429 as a typed provider throttle', () => {
    const suggestion = { communityJid, childGroupJid, creatorJid };

    expect(() => parseRejectCommunityGroupSuggestionResponse(
      rejectionResponse('reject-1', suggestion, false, { error: '429' }),
      { requestId: 'reject-1', suggestion, providerId: 'whatsmeow' as const }
    )).toThrow(TransportRateLimitError);
    try {
      parseRejectCommunityGroupSuggestionResponse(
        rejectionResponse('reject-1', suggestion, false, { error: '429' }),
        { requestId: 'reject-1', suggestion, providerId: 'whatsmeow' as const }
      );
    } catch (error) {
      expect(error).toMatchObject({
        providerId: 'whatsmeow',
        method: 'rejectCommunityGroupSuggestion',
        outcome: 'rejected',
        statusCode: 429
      });
    }
  });

  it('fails closed on an uncorrelated or incomplete mutation response', async () => {
    const suggestion = { communityJid, childGroupJid, creatorJid };
    expect(() => parseRejectCommunityGroupSuggestionResponse({
      tag: 'iq',
      attrs: { id: 'other-id', type: 'result' },
      content: []
    }, {
      requestId: 'reject-1',
      suggestion,
      providerId: 'whatsmeow' as const
    })).toThrow(/uncorrelated/i);

    expect(() => parseRejectCommunityGroupSuggestionResponse({
      tag: 'iq',
      attrs: { id: 'reject-1', type: 'result' },
      content: [{ tag: 'sub_group_suggestions_action', attrs: {}, content: [] }]
    }, {
      requestId: 'reject-1',
      suggestion,
      providerId: 'whatsmeow' as const
    })).toThrow(/exactly one reject child/i);
  });

  it('fails closed on unexpected row errors, attributes, or children', () => {
    const suggestion = { communityJid, childGroupJid, creatorJid };
    expect(() => parseRejectCommunityGroupSuggestionResponse(rejectionResponse(
      'reject-1',
      suggestion,
      false,
      { error: '500' }
    ), {
      requestId: 'reject-1',
      suggestion,
      providerId: 'whatsmeow' as const
    })).toThrow(/row error 500/i);

    expect(() => parseRejectCommunityGroupSuggestionResponse(rejectionResponse(
      'reject-1',
      suggestion,
      false,
      { code: '404' }
    ), {
      requestId: 'reject-1',
      suggestion,
      providerId: 'whatsmeow' as const
    })).toThrow(/unexpected code metadata/i);

    const responseWithChild = rejectionResponse('reject-1', suggestion);
    const action = (responseWithChild.content as BinaryNode[])[0];
    const reject = (action?.content as BinaryNode[])[0];
    const echoed = (reject?.content as BinaryNode[])[0];
    if (!echoed) {
      throw new Error('Fixture rejection response omitted its echoed suggestion.');
    }
    echoed.content = [{ tag: 'suggestion_not_found', attrs: {} }];
    expect(() => parseRejectCommunityGroupSuggestionResponse(responseWithChild, {
      requestId: 'reject-1',
      suggestion,
      providerId: 'whatsmeow' as const
    })).toThrow(/unexpected child metadata/i);
  });

  it('fails closed on attributes attached to mutation container nodes', () => {
    const suggestion = { communityJid, childGroupJid, creatorJid };
    const responseWithActionError = rejectionResponse('reject-1', suggestion);
    const actionWithError = (responseWithActionError.content as BinaryNode[])[0];
    if (!actionWithError) {
      throw new Error('Fixture rejection response omitted its action container.');
    }
    actionWithError.attrs.error = '500';
    expect(() => parseRejectCommunityGroupSuggestionResponse(responseWithActionError, {
      requestId: 'reject-1',
      suggestion,
      providerId: 'whatsmeow' as const
    })).toThrow(/action container returned unexpected attributes: error/i);

    const responseWithRejectError = rejectionResponse('reject-1', suggestion);
    const action = (responseWithRejectError.content as BinaryNode[])[0];
    const rejectWithError = (action?.content as BinaryNode[])[0];
    if (!rejectWithError) {
      throw new Error('Fixture rejection response omitted its reject container.');
    }
    rejectWithError.attrs.error = '500';
    expect(() => parseRejectCommunityGroupSuggestionResponse(responseWithRejectError, {
      requestId: 'reject-1',
      suggestion,
      providerId: 'whatsmeow' as const
    })).toThrow(/reject container returned unexpected attributes: error/i);
  });

  it('does not mistake a different creator for an already-known exact suggestion', async () => {
    const query = vi.fn(async (request: BinaryNode) => mexResponse(requestId(request), [
      suggestionNode(childGroupJid, '120363952630999@lid')
    ]));

    await expect(rejectCommunityGroupSuggestion({
      providerId: 'whatsmeow' as const, generateMessageTag: () => 'mex-1',
      query
    }, { communityJid, childGroupJid, creatorJid }, joinedSubgroupHintJid))
      .resolves.toEqual({ status: 'already-absent' });
    expect(query).toHaveBeenCalledOnce();
  });

  it('uses the pinned persisted operation ID', () => {
    expect(BAILEYS_QUERY_SUGGESTED_GROUPS_ID).toBe('23972005349071865');
  });
});

function mexResponse(
  requestId: string,
  nodes: unknown[],
  returnedCommunityJid = communityJid,
  connectionMetadata: Record<string, unknown> = {},
  includeTypename = true
): BinaryNode {
  return {
    tag: 'iq',
    attrs: { id: requestId, type: 'result' },
    content: [{
      tag: 'result',
      attrs: {},
      content: Buffer.from(JSON.stringify({
        data: {
          xwa2_group_query_by_id: {
            ...(includeTypename ? { __typename: 'XWA2CommunityGroup' } : {}),
            id: returnedCommunityJid,
            sub_group_suggestions: {
              edges: nodes.map((node) => ({ node })),
              ...connectionMetadata
            }
          }
        }
      }), 'utf8')
    }]
  };
}

function requestId(request: BinaryNode): string {
  const value = request.attrs.id;
  if (!value) {
    throw new Error('Fixture request is missing its correlation ID.');
  }
  return value;
}

function suggestionNode(jid: string, creator: string, subject = 'Ignored title'): Record<string, unknown> {
  return {
    id: jid,
    creator: { id: creator },
    subject: { value: subject },
    is_existing_group: true
  };
}

function rejectionResponse(
  requestId: string,
  suggestion: CommunityGroupSuggestion,
  notFound = false,
  extraAttributes: Record<string, string> = {}
): BinaryNode {
  return {
    tag: 'iq',
    attrs: { id: requestId, type: 'result' },
    content: [{
      tag: 'sub_group_suggestions_action',
      attrs: {},
      content: [{
        tag: 'reject',
        attrs: {},
        content: [{
          tag: 'sub_group_suggestion',
          attrs: {
            creator: suggestion.creatorJid,
            jid: suggestion.childGroupJid,
            ...(suggestion.creatorPnJid ? { creator_pn: suggestion.creatorPnJid } : {}),
            ...(notFound ? { error: '404' } : {}),
            ...extraAttributes
          }
        }]
      }]
    }]
  };
}
