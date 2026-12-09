import type { ProtocolNode as BinaryNode } from './protocolNode';
import type { ProtocolSocket } from './protocolSocket';
import type {
  CommunityGroupSuggestion,
  CommunityGroupSuggestionRejectionResult,
  CommunitySuggestionOperation
} from '../transportTypes';
import { TransportRateLimitError } from '../transportErrors';

// Persisted operation exported by WA Web's QuerySuggestedGroups document.
export const BAILEYS_QUERY_SUGGESTED_GROUPS_ID = '23972005349071865';

type CommunitySuggestionSocket = Pick<ProtocolSocket, 'generateMessageTag' | 'query' | 'providerId'>;

export async function listCommunityGroupSuggestions(
  socket: CommunitySuggestionSocket,
  communityJid: string,
  joinedSubgroupHintJid: string
): Promise<CommunityGroupSuggestion[]> {
  assertGroupJid(communityJid, 'communityJid');
  assertJoinedSubgroupHintJid(communityJid, joinedSubgroupHintJid);
  const requestId = requiredRequestId(socket.generateMessageTag());
  const response = await socket.query(buildCommunityGroupSuggestionsMexIq({
    requestId,
    communityJid,
    joinedSubgroupHintJid
  }));
  return parseCommunityGroupSuggestionsMexResponse(response, {
    requestId,
    communityJid
  });
}

export async function rejectCommunityGroupSuggestion(
  socket: CommunitySuggestionSocket,
  suggestion: CommunityGroupSuggestion,
  joinedSubgroupHintJid: string
): Promise<CommunityGroupSuggestionRejectionResult> {
  assertCommunityGroupSuggestion(suggestion);
  assertJoinedSubgroupHintJid(suggestion.communityJid, joinedSubgroupHintJid);
  const current = await listCommunityGroupSuggestions(
    socket,
    suggestion.communityJid,
    joinedSubgroupHintJid
  );
  const matches = matchingSuggestions(current, suggestion);
  if (matches.length === 0) {
    return { status: 'already-absent' };
  }
  if (matches.length !== 1) {
    throw new Error(
      `WhatsApp returned ${matches.length} indistinguishable community group suggestions for the exact child and creator IDs.`
    );
  }
  const listed = matches[0];
  if (!listed) {
    throw new Error('WhatsApp community group suggestion readback was internally inconsistent.');
  }
  if (
    listed.creatorPnJid &&
    suggestion.creatorPnJid &&
    listed.creatorPnJid !== suggestion.creatorPnJid
  ) {
    throw new Error('WhatsApp community group suggestion creator number JID does not match the listed suggestion.');
  }
  const exactSuggestion: CommunityGroupSuggestion = {
    communityJid: suggestion.communityJid,
    childGroupJid: suggestion.childGroupJid,
    creatorJid: suggestion.creatorJid,
    ...(suggestion.creatorPnJid || listed.creatorPnJid
      ? { creatorPnJid: suggestion.creatorPnJid ?? listed.creatorPnJid }
      : {})
  };
  const requestId = requiredRequestId(socket.generateMessageTag());
  const response = await socket.query(buildRejectCommunityGroupSuggestionIq({
    requestId,
    suggestion: exactSuggestion
  }));
  const result = parseRejectCommunityGroupSuggestionResponse(response, {
    requestId,
    suggestion: exactSuggestion,
    providerId: socket.providerId
  });
  if (result === 'rejected') {
    return { status: 'rejected' };
  }

  // A relay-side not-found result can be a concurrent idempotent rejection. It
  // is successful only after a strict authoritative readback proves absence.
  const readback = await listCommunityGroupSuggestions(
    socket,
    suggestion.communityJid,
    joinedSubgroupHintJid
  );
  if (matchingSuggestions(readback, suggestion).length === 0) {
    return { status: 'already-absent' };
  }
  throw new Error('WhatsApp reported the community group suggestion as absent, but strict readback still returned it.');
}

/** The Baileys fork's suggestion mutations with candidate payloads from Cobalt's typed stanzas. */
export async function mutateCommunitySuggestion(
  socket: CommunitySuggestionSocket,
  communityJid: string,
  hintGroupJid: string,
  operation: CommunitySuggestionOperation
): Promise<{ status: 'submitted' | 'approved'; childGroupJid: string }> {
  assertGroupJid(communityJid, 'communityJid');
  assertJoinedSubgroupHintJid(communityJid, hintGroupJid);
  const requestId = requiredRequestId(socket.generateMessageTag());

  if (operation.kind === 'approve') {
    const proposed = { communityJid, childGroupJid: operation.childGroupJid, creatorJid: operation.creatorJid };
    assertCommunityGroupSuggestion(proposed);
    const matches = matchingSuggestions(await listCommunityGroupSuggestions(socket, communityJid, hintGroupJid), proposed);
    if (matches.length !== 1 || !matches[0]) throw new Error('Refresh the community and choose an exact current suggestion.');
    const iq = buildCommunitySuggestionDecisionIq(requestId, matches[0]);
    const response = assertIqResult(await socket.query(iq), requestId, 'community group suggestion approval');
    const approval = onlyChild(response, 'sub_group_suggestions_action', 'community group suggestion approval');
    const approved = onlyChild(approval, 'approve', 'community group suggestion approval');
    const row = onlyChild(approved, 'sub_group_suggestion', 'community group suggestion approval');
    if (row.attrs.error || nodeChildren(row, 'approved group').length ||
        row.attrs.creator !== proposed.creatorJid || row.attrs.jid !== proposed.childGroupJid) {
      throw new Error('WhatsApp did not confirm the requested subgroup approval.');
    }
    const current = await listCommunityGroupSuggestions(socket, communityJid, hintGroupJid);
    if (matchingSuggestions(current, proposed).length) throw new Error('WhatsApp still lists that suggestion as pending.');
    return { status: 'approved', childGroupJid: proposed.childGroupJid };
  }

  const hidden = operation.hidden ? [{ tag: 'hidden_group', attrs: {} }] : [];
  let contents: BinaryNode[];
  if (operation.kind === 'submit') {
    assertGroupJid(operation.childGroupJid, 'childGroupJid');
    if (operation.childGroupJid === communityJid) throw new Error('Choose a separate group to suggest.');
    contents = [{ tag: 'group', attrs: { jid: operation.childGroupJid }, content: hidden }];
  } else {
    const subject = operation.title.trim();
    if (!subject || subject.length > 100) throw new Error('Choose a non-empty subgroup name up to 100 characters.');
    contents = [{ tag: 'subject', attrs: {}, content: Buffer.from(subject, 'utf8') }, ...hidden];
  }
  const created = assertIqResult(await socket.query({
    tag: 'iq', attrs: { id: requestId, type: 'set', xmlns: 'w:g2', to: communityJid },
    content: [{ tag: 'sub_group_suggestion', attrs: {}, content: contents }]
  }), requestId, 'community group suggestion submission');
  const suggestion = onlyChild(created, 'sub_group_suggestion', 'community group suggestion submission');
  const row = operation.kind === 'submit'
    ? onlyChild(suggestion, 'group', 'community group suggestion submission')
    : suggestion;
  if (operation.kind === 'submit-new') {
    assertUserJid(requiredAttribute(row, 'creator', 'new group suggestion'), 'new group suggestion creator');
  }
  const childGroupJid = requiredAttribute(row, 'jid', 'suggested group');
  assertGroupJid(childGroupJid, 'suggested group');
  if (row.attrs.error || nodeChildren(row, 'suggested group').length ||
      (operation.kind === 'submit' && childGroupJid !== operation.childGroupJid)) {
    throw new Error('WhatsApp did not confirm the requested subgroup suggestion.');
  }
  return { status: 'submitted', childGroupJid };
}

export function buildCommunitySuggestionDecisionIq(requestId: string, suggestion: CommunityGroupSuggestion): BinaryNode {
  return buildCommunitySuggestionActionIq({ requestId, suggestion, action: 'approve' });
}

export function buildCommunityGroupSuggestionsMexIq(input: {
  requestId: string;
  communityJid: string;
  joinedSubgroupHintJid: string;
}): BinaryNode {
  assertRequestId(input.requestId);
  assertGroupJid(input.communityJid, 'communityJid');
  assertJoinedSubgroupHintJid(input.communityJid, input.joinedSubgroupHintJid);
  return {
    tag: 'iq',
    attrs: {
      id: input.requestId,
      type: 'get',
      to: '@s.whatsapp.net',
      xmlns: 'w:mex'
    },
    content: [{
      tag: 'query',
      attrs: { query_id: BAILEYS_QUERY_SUGGESTED_GROUPS_ID },
      content: Buffer.from(JSON.stringify({
        variables: {
          group_id: input.communityJid,
          query_context: 'INTERACTIVE',
          sub_group_hint_id: input.joinedSubgroupHintJid
        }
      }), 'utf8')
    }]
  };
}

export function parseCommunityGroupSuggestionsMexResponse(
  value: unknown,
  expected: { requestId: string; communityJid: string }
): CommunityGroupSuggestion[] {
  assertRequestId(expected.requestId);
  assertGroupJid(expected.communityJid, 'communityJid');
  const response = assertIqResult(value, expected.requestId, 'QuerySuggestedGroups');
  const result = onlyChild(response, 'result', 'QuerySuggestedGroups response');
  if (result.attrs.format === 'argo') {
    throw new Error('QuerySuggestedGroups returned unsupported Argo content to the Baileys JSON feature boundary.');
  }
  const envelope = jsonObject(result.content, 'QuerySuggestedGroups result');
  if ('errors' in envelope) {
    if (!Array.isArray(envelope.errors)) {
      throw new Error('QuerySuggestedGroups returned a malformed errors field.');
    }
    if (envelope.errors.length > 0) {
      throw new Error('QuerySuggestedGroups returned one or more GraphQL errors.');
    }
  }
  const data = objectField(envelope, 'data', 'QuerySuggestedGroups result');
  const group = objectField(data, 'xwa2_group_query_by_id', 'QuerySuggestedGroups data');
  const returnedCommunityJid = stringField(group, 'id', 'QuerySuggestedGroups community');
  assertGroupJid(returnedCommunityJid, 'QuerySuggestedGroups community id');
  if (returnedCommunityJid !== expected.communityJid) {
    throw new Error('QuerySuggestedGroups returned a different community JID than requested.');
  }
  if (group.__typename !== 'XWA2CommunityGroup') {
    throw new Error('QuerySuggestedGroups did not return a community group.');
  }
  const suggestions = objectField(group, 'sub_group_suggestions', 'QuerySuggestedGroups community');
  const edges = arrayField(suggestions, 'edges', 'QuerySuggestedGroups suggestions');
  assertUnpaginatedSuggestionConnection(suggestions);

  return edges.map((edge, index) => {
    const edgeObject = record(edge, `QuerySuggestedGroups edge ${index}`);
    const node = objectField(edgeObject, 'node', `QuerySuggestedGroups edge ${index}`);
    const childGroupJid = stringField(node, 'id', `QuerySuggestedGroups edge ${index} node`);
    assertGroupJid(childGroupJid, `QuerySuggestedGroups edge ${index} child id`);
    const creator = objectField(node, 'creator', `QuerySuggestedGroups edge ${index} node`);
    const creatorJid = stringField(creator, 'id', `QuerySuggestedGroups edge ${index} creator`);
    assertUserJid(creatorJid, `QuerySuggestedGroups edge ${index} creator id`);
    if (typeof node.is_existing_group !== 'boolean') {
      throw new Error(`QuerySuggestedGroups edge ${index} is missing its existing-group discriminator.`);
    }
    return {
      communityJid: returnedCommunityJid,
      childGroupJid,
      creatorJid
    };
  });
}

function assertUnpaginatedSuggestionConnection(connection: Record<string, unknown>): void {
  // The pinned QuerySuggestedGroups operation requests the entire suggestion
  // connection: it has no cursor/limit variables and selects no pagination or
  // count fields. Treat unexpected completeness metadata as a protocol change
  // instead of allowing a partial result to prove that a suggestion is absent.
  const unsupportedCompletenessFields = [
    'page_info',
    'pageInfo',
    'total_count',
    'totalCount',
    'count',
    'has_next_page',
    'hasNextPage',
    'next_cursor',
    'nextCursor'
  ];
  const exposed = unsupportedCompletenessFields.find((field) => field in connection);
  if (exposed) {
    throw new Error(
      `QuerySuggestedGroups exposed unsupported pagination/count field ${exposed}; suggestion enumeration completeness is not proven.`
    );
  }
}

export function buildRejectCommunityGroupSuggestionIq(input: {
  requestId: string;
  suggestion: CommunityGroupSuggestion;
}): BinaryNode {
  return buildCommunitySuggestionActionIq({ ...input, action: 'reject' });
}

function buildCommunitySuggestionActionIq(input: {
  requestId: string;
  suggestion: CommunityGroupSuggestion;
  action: 'reject' | 'approve';
}): BinaryNode {
  assertRequestId(input.requestId);
  assertCommunityGroupSuggestion(input.suggestion);
  return {
    tag: 'iq',
    attrs: {
      id: input.requestId,
      type: 'set',
      xmlns: 'w:g2',
      to: input.suggestion.communityJid
    },
    content: [{
      tag: 'sub_group_suggestions_action',
      attrs: {},
      content: [{
        tag: input.action,
        attrs: {},
        content: [{
          tag: 'sub_group_suggestion',
          attrs: {
            creator: input.suggestion.creatorJid,
            jid: input.suggestion.childGroupJid,
            ...(input.suggestion.creatorPnJid ? { creator_pn: input.suggestion.creatorPnJid } : {})
          }
        }]
      }]
    }]
  };
}

export function parseRejectCommunityGroupSuggestionResponse(
  value: unknown,
  expected: { requestId: string; suggestion: CommunityGroupSuggestion; providerId: ProtocolSocket['providerId'] }
): 'rejected' | 'not-found' {
  assertRequestId(expected.requestId);
  assertCommunityGroupSuggestion(expected.suggestion);
  const response = assertIqResult(value, expected.requestId, 'community group suggestion rejection');
  const action = onlyChild(response, 'sub_group_suggestions_action', 'community group suggestion rejection response');
  assertNoAttributes(action, 'community group suggestion rejection action container');
  const reject = onlyChild(action, 'reject', 'community group suggestion rejection action');
  assertNoAttributes(reject, 'community group suggestion rejection reject container');
  const echoed = onlyChild(reject, 'sub_group_suggestion', 'community group suggestion rejection result');
  const creatorJid = requiredAttribute(echoed, 'creator', 'community group suggestion rejection result');
  const childGroupJid = requiredAttribute(echoed, 'jid', 'community group suggestion rejection result');
  assertUserJid(creatorJid, 'community group suggestion rejection creator');
  assertGroupJid(childGroupJid, 'community group suggestion rejection child');
  if (
    creatorJid !== expected.suggestion.creatorJid ||
    childGroupJid !== expected.suggestion.childGroupJid
  ) {
    throw new Error('WhatsApp community group suggestion rejection echoed different identity fields.');
  }
  const echoedCreatorPnJid = echoed.attrs.creator_pn;
  if (echoedCreatorPnJid !== undefined) {
    assertPhoneJid(echoedCreatorPnJid, 'community group suggestion rejection creator number JID');
    if (expected.suggestion.creatorPnJid && echoedCreatorPnJid !== expected.suggestion.creatorPnJid) {
      throw new Error('WhatsApp community group suggestion rejection echoed a different creator number JID.');
    }
  }
  const allowedAttributes = new Set(['creator', 'jid', 'creator_pn', 'error']);
  const unexpectedAttribute = Object.keys(echoed.attrs)
    .find((attribute) => !allowedAttributes.has(attribute));
  if (unexpectedAttribute) {
    throw new Error(
      `WhatsApp community group suggestion rejection returned unexpected ${unexpectedAttribute} metadata.`
    );
  }
  const children = nodeChildren(echoed, 'community group suggestion rejection result');
  if (children.length !== 0) {
    throw new Error('WhatsApp community group suggestion rejection returned unexpected child metadata.');
  }
  const rowError = echoed.attrs.error;
  if (rowError === undefined) {
    return 'rejected';
  }
  if (rowError === '404') {
    return 'not-found';
  }
  if (rowError === '429') {
    const cause = Object.assign(
      new Error('WhatsApp rejected the community group suggestion row with status 429.'),
      { statusCode: 429 }
    );
    throw new TransportRateLimitError({
      providerId: expected.providerId,
      method: 'rejectCommunityGroupSuggestion',
      source: 'provider',
      outcome: 'rejected',
      cause
    });
  }
  throw new Error(`WhatsApp community group suggestion rejection returned row error ${rowError}.`);
}

function matchingSuggestions(
  suggestions: readonly CommunityGroupSuggestion[],
  target: CommunityGroupSuggestion
): CommunityGroupSuggestion[] {
  return suggestions.filter((suggestion) =>
    suggestion.communityJid === target.communityJid &&
    suggestion.childGroupJid === target.childGroupJid &&
    suggestion.creatorJid === target.creatorJid
  );
}

function assertCommunityGroupSuggestion(suggestion: CommunityGroupSuggestion): void {
  assertGroupJid(suggestion.communityJid, 'suggestion.communityJid');
  assertGroupJid(suggestion.childGroupJid, 'suggestion.childGroupJid');
  assertUserJid(suggestion.creatorJid, 'suggestion.creatorJid');
  if (suggestion.creatorPnJid !== undefined) {
    assertPhoneJid(suggestion.creatorPnJid, 'suggestion.creatorPnJid');
  }
}

function assertJoinedSubgroupHintJid(communityJid: string, joinedSubgroupHintJid: string): void {
  assertGroupJid(joinedSubgroupHintJid, 'joinedSubgroupHintJid');
  if (joinedSubgroupHintJid === communityJid) {
    throw new Error('joinedSubgroupHintJid must identify a joined child group, not the parent community.');
  }
}

function assertGroupJid(value: string, label: string): void {
  const jid = exactJid(value, label);
  if (jid.server !== 'g.us') {
    throw new Error(`${label} must be an exact WhatsApp group JID.`);
  }
}

function assertUserJid(value: string, label: string): void {
  const jid = exactJid(value, label);
  if (!['s.whatsapp.net', 'lid', 'hosted', 'hosted.lid'].includes(jid.server)) {
    throw new Error(`${label} must be an exact WhatsApp user JID.`);
  }
}

function assertPhoneJid(value: string, label: string): void {
  const jid = exactJid(value, label);
  if (jid.server !== 's.whatsapp.net') {
    throw new Error(`${label} must be an exact WhatsApp phone-number JID.`);
  }
}

function exactJid(value: string, label: string): { user: string; server: string } {
  if (typeof value !== 'string' || value !== value.trim() || /\s/.test(value)) {
    throw new Error(`${label} must be an exact non-empty WhatsApp JID.`);
  }
  const parts = value.split('@');
  if (parts.length !== 2 || !parts[0] || !parts[1] || parts[0].includes(':')) {
    throw new Error(`${label} must be an exact non-device WhatsApp JID.`);
  }
  return { user: parts[0], server: parts[1] };
}

function requiredRequestId(value: string): string {
  assertRequestId(value);
  return value;
}

function assertRequestId(value: string): void {
  if (typeof value !== 'string' || value.length === 0 || value !== value.trim()) {
    throw new Error('The WhatsApp session generated an invalid request ID for the community suggestion protocol.');
  }
}

function assertIqResult(value: unknown, requestId: string, context: string): BinaryNode {
  const node = binaryNode(value, `${context} IQ`);
  if (node.tag !== 'iq' || node.attrs.type !== 'result' || node.attrs.id !== requestId) {
    throw new Error(`${context} returned an uncorrelated or non-result IQ.`);
  }
  return node;
}

function onlyChild(node: BinaryNode, tag: string, context: string): BinaryNode {
  const children = nodeChildren(node, context);
  const matches = children.filter((child) => child.tag === tag);
  if (matches.length !== 1 || children.length !== 1 || !matches[0]) {
    throw new Error(`${context} must contain exactly one ${tag} child.`);
  }
  return matches[0];
}

function nodeChildren(node: BinaryNode, context: string): BinaryNode[] {
  if (node.content === undefined) {
    return [];
  }
  if (!Array.isArray(node.content)) {
    throw new Error(`${context} returned non-node child content.`);
  }
  return node.content.map((child, index) => binaryNode(child, `${context} child ${index}`));
}

function binaryNode(value: unknown, context: string): BinaryNode {
  const valueRecord = record(value, context);
  if (typeof valueRecord.tag !== 'string' || !isRecord(valueRecord.attrs)) {
    throw new Error(`${context} is not a valid binary node.`);
  }
  for (const attribute of Object.values(valueRecord.attrs)) {
    if (typeof attribute !== 'string') {
      throw new Error(`${context} contains a non-string attribute.`);
    }
  }
  return valueRecord as unknown as BinaryNode;
}

function requiredAttribute(node: BinaryNode, key: string, context: string): string {
  const value = node.attrs[key];
  if (!value) {
    throw new Error(`${context} is missing the ${key} attribute.`);
  }
  return value;
}

function assertNoAttributes(node: BinaryNode, context: string): void {
  const attributes = Object.keys(node.attrs);
  if (attributes.length > 0) {
    throw new Error(`${context} returned unexpected attributes: ${attributes.join(', ')}.`);
  }
}

function jsonObject(content: BinaryNode['content'], context: string): Record<string, unknown> {
  if (!(typeof content === 'string' || content instanceof Uint8Array)) {
    throw new Error(`${context} did not contain JSON bytes.`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(typeof content === 'string' ? content : Buffer.from(content).toString('utf8'));
  } catch {
    throw new Error(`${context} contained malformed JSON.`);
  }
  return record(parsed, context);
}

function objectField(value: Record<string, unknown>, key: string, context: string): Record<string, unknown> {
  return record(value[key], `${context}.${key}`);
}

function arrayField(value: Record<string, unknown>, key: string, context: string): unknown[] {
  const field = value[key];
  if (!Array.isArray(field)) {
    throw new Error(`${context}.${key} must be an array.`);
  }
  return field;
}

function stringField(value: Record<string, unknown>, key: string, context: string): string {
  const field = value[key];
  if (typeof field !== 'string' || !field) {
    throw new Error(`${context}.${key} must be a non-empty string.`);
  }
  return field;
}

function record(value: unknown, context: string): Record<string, unknown> {
  if (!isRecord(value)) {
    throw new Error(`${context} must be an object.`);
  }
  return value;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
