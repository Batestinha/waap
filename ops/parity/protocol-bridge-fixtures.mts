/**
 * Generates the wire-parity fixtures for the whatsmeow protocol bridge (protocol_bridge_test.go).
 *
 * Every request the runtime builds is encoded here by the Baileys binary encoder, which sent these
 * stanzas before 12-09, and every sample response is decoded by the Baileys decoder. The Go test
 * proves the bridge sends the same stanzas and hands the runtime the same responses.
 *
 * Baileys is gone: WABP removed @whiskeysockets/baileys on 12-09, after R1 moved its operations to
 * whatsmeow. This generator was last run before that removal and needs the package (from 317a853cf or
 * earlier) to run again. No tsconfig include or test runner picks it up; the fixtures it wrote stay
 * committed and the Go test keeps reading them.
 *
 * Run once while @whiskeysockets/baileys is installed:  npx tsx ops/parity/protocol-bridge-fixtures.mts
 * The output is committed; the test needs no Node or Baileys.
 */
import { writeFileSync } from 'node:fs';
import { decodeBinaryNode, encodeBinaryNode, type BinaryNode } from '@whiskeysockets/baileys';
import { buildGroupParticipantIdentityEvidence } from '../../packages/plugin-sdk/src/participant-evidence';
import {
  buildCommunityLinkedGroupsReadIq,
  buildCommunityMutationIq,
  buildPendingInviteV4ClearIq
} from '../../src/platform/transport/protocol/communityLinks';
import {
  buildCommunityGroupSuggestionsMexIq,
  buildCommunitySuggestionDecisionIq,
  buildRejectCommunityGroupSuggestionIq,
  mutateCommunitySuggestion
} from '../../src/platform/transport/protocol/communitySuggestions';
import { buildCommunityCandidateCreateIq } from '../../src/platform/transport/protocol/communityCandidateCreate';
import { buildBusinessProfileQuery, buildCatalogQuery } from '../../src/platform/transport/protocol/businessCatalog';
import { groupMetadataQuery } from '../../src/platform/transport/protocol/protocolSocket';
import { toBridgeWireNode } from '../../src/platform/transport/protocol/bridgeProtocolSocket';
import type { ProtocolNode } from '../../src/platform/transport/protocol/protocolNode';
import type { ProtocolSocket } from '../../src/platform/transport/protocol/protocolSocket';

const OUTPUT = 'src/platform/transport/whatsmeow/internal/daemon/testdata/protocol_bridge/fixtures.json';
const community = '120363000000000001@g.us';
const child = '120363000000000002@g.us';
const requestId = '41234.5678-12';
const suggestion = { communityJid: community, childGroupJid: child, creatorJid: '100000000000031@lid' };

function encode(node: ProtocolNode): string {
  return Buffer.from(encodeBinaryNode(node as BinaryNode)).toString('base64');
}

/** Each attribute (and text content) alone, so the Go test can compare its exact wire form. */
function pieces(node: ProtocolNode, out: Array<{ key: string; value: string; text: boolean; bytes: string }> = []) {
  for (const [key, value] of Object.entries(node.attrs)) {
    if (value === undefined || value === null) continue;
    out.push({ key, value, text: false, bytes: encode({ tag: 'x', attrs: { [key]: value } }) });
  }
  if (typeof node.content === 'string') {
    out.push({ key: '', value: node.content, text: true, bytes: encode({ tag: 'x', attrs: {}, content: node.content }) });
  }
  if (Array.isArray(node.content)) for (const childNode of node.content) pieces(childNode, out);
  return out;
}

async function captured(run: (socket: ProtocolSocket) => Promise<unknown>): Promise<ProtocolNode> {
  let node: ProtocolNode | undefined;
  const socket: ProtocolSocket = {
    providerId: 'whatsmeow',
    user: { id: '351900000009:3@s.whatsapp.net', lid: '100000000000009:3@lid' },
    generateMessageTag: () => requestId,
    query: async (request) => {
      node = request;
      throw new Error('captured');
    },
    groupMetadata: async () => { throw new Error('captured'); }
  };
  await run(socket).catch(() => undefined);
  if (!node) throw new Error('no request captured');
  return node;
}

const creatorEvidence = buildGroupParticipantIdentityEvidence({
  identityId: 'fixture-creator',
  canonicalWid: '351900000001@c.us',
  providerTargets: { baileys: '351900000001@s.whatsapp.net', whatsmeow: '100000000000021@lid' },
  correlationWids: ['351900000001@s.whatsapp.net', '100000000000021@lid']
});

async function main(): Promise<void> {
const requests: Record<string, ProtocolNode> = {
  linkedGroupsRead: buildCommunityLinkedGroupsReadIq({ requestId, parentCommunityJid: community }),
  link: buildCommunityMutationIq({ requestId, operation: 'link', childGroupJid: child, parentCommunityJid: community }),
  linkHidden: buildCommunityMutationIq({ requestId, operation: 'link', childGroupJid: child, parentCommunityJid: community, hidden: true }),
  unlink: buildCommunityMutationIq({ requestId, operation: 'unlink', childGroupJid: child, parentCommunityJid: community }),
  pendingInviteClear: buildPendingInviteV4ClearIq({
    requestId, childGroupJid: child, participantJids: ['351900000001@s.whatsapp.net', '100000000000021@lid']
  }),
  suggestionsList: buildCommunityGroupSuggestionsMexIq({ requestId, communityJid: community, joinedSubgroupHintJid: child }),
  suggestionReject: buildRejectCommunityGroupSuggestionIq({ requestId, suggestion }),
  suggestionApprove: buildCommunitySuggestionDecisionIq(requestId, suggestion),
  suggestionSubmit: await captured((socket) => mutateCommunitySuggestion(socket, community, child, {
    kind: 'submit', childGroupJid: '120363000000000003@g.us', hidden: true
  } as never)),
  suggestionCreate: await captured((socket) => mutateCommunitySuggestion(socket, community, child, {
    kind: 'create', title: 'Fixture subgroup ✓', hidden: false
  } as never)),
  candidateCreate: buildCommunityCandidateCreateIq({
    requestId,
    subject: 'Fixture event 12/12',
    createKey: '3EB0A1B2C3D4E5F60718',
    parentCommunityJid: community,
    creatorEvidence,
    membershipApprovalMode: true,
    hidden: true,
    privacyToken: Uint8Array.from([1, 2, 3, 250, 251, 252])
  }),
  candidateCreatePlain: buildCommunityCandidateCreateIq({
    requestId, subject: 'Plain', createKey: '3EB0FFFFFFFFFFFFFFFF', parentCommunityJid: community, creatorEvidence
  }),
  groupMetadata: { ...groupMetadataQuery(child), attrs: { ...groupMetadataQuery(child).attrs, id: requestId } },
  catalog: { ...buildCatalogQuery({ jid: '351911111111@s.whatsapp.net', limit: 20 }), attrs: { ...buildCatalogQuery({ jid: '351911111111@s.whatsapp.net', limit: 20 }).attrs, id: requestId } },
  catalogCursorText: buildCatalogQuery({ jid: '351911111111@s.whatsapp.net', limit: 20, cursor: 'AQHRmixedCursor_1' }),
  catalogCursorHex: buildCatalogQuery({ jid: '351911111111@s.whatsapp.net', limit: 20, cursor: 'ABCDEF0123' }),
  businessProfile: buildBusinessProfileQuery('351911111111@s.whatsapp.net'),
  historyPropsAccount: { tag: 'iq', attrs: { to: '@s.whatsapp.net', xmlns: 'abt', type: 'get', id: requestId }, content: [{ tag: 'props', attrs: { protocol: '1' } }] },
  historyPropsGroup: { tag: 'iq', attrs: { to: '@s.whatsapp.net', xmlns: 'abt', type: 'get', id: requestId }, content: [{ tag: 'props', attrs: { group: child } }] }
};
for (const node of Object.values(requests)) node.attrs.id ??= requestId;

const responses: Record<string, ProtocolNode> = {
  groupMetadata: {
    tag: 'iq', attrs: { from: child, id: requestId, type: 'result' },
    content: [{
      tag: 'group',
      attrs: {
        id: '120363000000000002', creator: '351900000001@s.whatsapp.net', creation: '1700000000', subject: 'Fixture ✓',
        s_t: '1700000001', s_o: '100000000000021@lid', size: '3', addressing_mode: 'lid'
      },
      content: [
        { tag: 'participant', attrs: { jid: '100000000000021@lid', phone_number: '351900000001@s.whatsapp.net', type: 'superadmin' } },
        { tag: 'participant', attrs: { jid: '100000000000022@lid', type: 'admin', join_time: '1700000100' } },
        { tag: 'participant', attrs: { jid: '351900000003:12@s.whatsapp.net' } },
        { tag: 'description', attrs: { id: 'ABCDEF0123456789', t: '1700000002', participant: '100000000000021@lid' },
          content: [{ tag: 'body', attrs: {}, content: Buffer.from('A description with émoji 🎉') }] },
        { tag: 'linked_parent', attrs: { jid: community } },
        { tag: 'membership_approval_mode', attrs: {}, content: [{ tag: 'group_join', attrs: { state: 'on' } }] },
        { tag: 'ephemeral', attrs: { expiration: '86400' } },
        { tag: 'member_add_mode', attrs: {}, content: 'all_member_add' },
        { tag: 'member_share_group_history_mode', attrs: {}, content: 'all_member_share' },
        { tag: 'announcement', attrs: {} }
      ]
    }]
  },
  linkResult: {
    tag: 'iq', attrs: { from: community, id: requestId, type: 'result' },
    content: [{ tag: 'links', attrs: {}, content: [{ tag: 'link', attrs: { link_type: 'sub_group' }, content: [{
      tag: 'group', attrs: { jid: child },
      content: [{ tag: 'participant', attrs: { jid: '100000000000023@lid', error: '403' } }, { tag: 'hidden_group', attrs: {} }]
    }] }] }]
  },
  linkedGroups: {
    tag: 'iq', attrs: { from: community, id: requestId, type: 'result' },
    content: [{ tag: 'sub_groups', attrs: {}, content: [
      { tag: 'group', attrs: { id: '120363000000000002', subject: 'Child', s_t: '1700000003' } },
      { tag: 'group', attrs: { id: '120363000000000004', subject: 'Other' }, content: [{ tag: 'hidden_group', attrs: {} }] }
    ] }]
  },
  mexResult: {
    tag: 'iq', attrs: { from: '@s.whatsapp.net', id: requestId, type: 'result' },
    content: [{ tag: 'result', attrs: {}, content: Buffer.from(JSON.stringify({ data: { xwa2_group_query_by_id: { id: community } } })) }]
  },
  rateLimited: {
    tag: 'iq', attrs: { from: community, id: requestId, type: 'error' },
    content: [{ tag: 'error', attrs: { code: '429', text: 'rate-overlimit' } }]
  },
  catalog: {
    tag: 'iq', attrs: { from: '@s.whatsapp.net', id: requestId, type: 'result' },
    content: [{ tag: 'product_catalog', attrs: {}, content: [
      { tag: 'product', attrs: { is_hidden: 'false' }, content: [
        { tag: 'id', attrs: {}, content: Buffer.from('7000000000000001') },
        { tag: 'name', attrs: {}, content: Buffer.from('Cake') },
        { tag: 'url', attrs: {}, content: Buffer.from('https://example.invalid/cake') }
      ] },
      { tag: 'paging', attrs: {}, content: [{ tag: 'after', attrs: {}, content: 'AQHRmixedCursor_2' }] }
    ] }]
  },
  abtProps: {
    tag: 'iq', attrs: { from: '@s.whatsapp.net', id: requestId, type: 'result' },
    content: [{ tag: 'props', attrs: { protocol: '1', hash: 'abc' }, content: [
      { tag: 'prop', attrs: { config_code: '15313', config_value: 'true' } },
      { tag: 'prop', attrs: { config_code: '18405', config_value: '100' } }
    ] }]
  },
  deviceJids: {
    tag: 'iq', attrs: { from: '@s.whatsapp.net', id: requestId, type: 'result' },
    content: [{ tag: 'list', attrs: {}, content: [
      { tag: 'device', attrs: { jid: '351900000001:5@s.whatsapp.net' } },
      { tag: 'device', attrs: { jid: '100000000000021:7@lid' } },
      { tag: 'empty', attrs: {}, content: [] }
    ] }]
  }
};

const out = {
  generatedBy: 'ops/parity/protocol-bridge-fixtures.ts with @whiskeysockets/baileys 7.0.0-rc14 (patched)',
  requests: Object.fromEntries(Object.entries(requests).map(([name, node]) => [name, {
    wire: toBridgeWireNode(node),
    baileys: encode(node),
    pieces: pieces(node)
  }])),
  responses: Object.fromEntries(await Promise.all(Object.entries(responses).map(async ([name, node]) => {
    const bytes = encodeBinaryNode(node as BinaryNode);
    const decoded = await decodeBinaryNode(Buffer.from(bytes));
    return [name, { bytes: Buffer.from(bytes).toString('base64'), decoded: toBridgeWireNode(decoded as ProtocolNode) }];
  })))
};
writeFileSync(OUTPUT, `${JSON.stringify(out, null, 2)}\n`);
console.log(`wrote ${Object.keys(out.requests).length} requests and ${Object.keys(out.responses).length} responses to ${OUTPUT}`);
}

void main().catch((error: unknown) => {
  console.error(error);
  process.exitCode = 1;
});
