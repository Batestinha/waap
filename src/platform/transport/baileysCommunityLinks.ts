import type { BinaryNode, GroupMetadata, GroupParticipant, WASocket } from '@whiskeysockets/baileys';
import {
  groupParticipantIdentityEvidenceSchema,
  GroupParticipantIdentityCorrelationError,
  type GroupParticipantIdentityEvidence,
  type GroupParticipantIdentityObservation
} from '../identity/groupParticipantIdentityEvidence';
import type { IdentityAddressService } from '../identity/identityAddressService';
import {
  findTransportRateLimitError,
  normalizeStructuredTransportRateLimitError
} from './transportErrors';

export type BaileysCommunityMutationOperation = 'link' | 'unlink';

type CommunityLinkSocket = Pick<
  WASocket,
  'generateMessageTag' | 'groupMetadata' | 'query' | 'user'
>;

type ParticipantIdentityAuthority = Pick<
  IdentityAddressService,
  | 'resolveStableIdentity'
  | 'resolveGroupParticipantEvidenceByIdentityId'
  | 'correlateGroupParticipantEvidence'
>;

const LINK_GROUP_ROW_ERROR_CODES = new Set([400, 401, 403, 404, 406, 409, 419, 429, 433, 500]);
const UNLINK_GROUP_ROW_ERROR_CODES = new Set([400, 401, 404, 406, 429, 500, 530]);
const LINK_PARTICIPANT_ERROR_CODE = 403;
const PENDING_INVITE_ALREADY_ABSENT_ERROR_CODE = 404;

export interface BaileysCommunityParticipantFailure {
  jid: string;
  errorCode: 403;
}

export interface BaileysCommunityMutationResult {
  operation: BaileysCommunityMutationOperation;
  childGroupJid: string;
  parentCommunityJid: string;
  participantFailures: readonly BaileysCommunityParticipantFailure[];
}

export interface BaileysCommunityLinkedGroupsReadResult {
  parentCommunityJid: string;
  linkedGroupJids: readonly string[];
}

export type BaileysCommunityLinkProbeBlockerCode =
  | 'connected_identity_unavailable'
  | 'child_metadata_unreadable'
  | 'child_metadata_mismatch'
  | 'child_is_community'
  | 'child_linked_elsewhere'
  | 'child_bot_not_participant'
  | 'child_bot_not_admin'
  | 'required_participant_missing'
  | 'parent_metadata_unreadable'
  | 'parent_metadata_mismatch'
  | 'parent_not_community'
  | 'parent_bot_not_participant'
  | 'parent_bot_not_admin';

export interface BaileysCommunityLinkProbeBlocker {
  code: BaileysCommunityLinkProbeBlockerCode;
  message: string;
}

export interface BaileysCommunityLinkGroupProbe {
  requestedJid: string;
  observedJid: string | null;
  subject: string | null;
  isCommunity: boolean | null;
  isCommunityAnnounce: boolean | null;
  linkedParent: string | null;
  addressingMode: string | null;
  joinApprovalMode: boolean | null;
  participants: readonly GroupParticipantIdentityObservation[];
  botParticipantJid: string | null;
  botIsAdmin: boolean | null;
  botIsSuperAdmin: boolean | null;
  metadataError: string | null;
}

export interface BaileysCommunityLinkReadiness {
  observedAt: string;
  childGroupJid: string;
  parentCommunityJid: string;
  readyForMutation: boolean;
  blockers: readonly BaileysCommunityLinkProbeBlocker[];
  child: BaileysCommunityLinkGroupProbe;
  parent: BaileysCommunityLinkGroupProbe;
  expectedParticipantIdentities: readonly {
    identityId: string;
    evidenceDigest: string;
    providerJid: string;
  }[];
  missingExpectedParticipantIdentityIds: readonly string[];
  pendingInviteV4: {
    serverQueryable: false;
    source: 'client_store_only';
  };
  childMetadata?: GroupMetadata | undefined;
  parentMetadata?: GroupMetadata | undefined;
}

export type BaileysCommunityLinkReady = BaileysCommunityLinkReadiness & {
  readyForMutation: true;
  childMetadata: GroupMetadata;
  parentMetadata: GroupMetadata;
};

export interface BaileysCommunitySubgroupCandidateParentReadiness {
  observedAt: string;
  parentCommunityJid: string;
  readyForCreation: boolean;
  blockers: readonly BaileysCommunityLinkProbeBlocker[];
  parent: BaileysCommunityLinkGroupProbe;
  parentMetadata?: GroupMetadata | undefined;
}

export type BaileysCommunitySubgroupCandidateParentReady =
  BaileysCommunitySubgroupCandidateParentReadiness & {
    readyForCreation: true;
    parentMetadata: GroupMetadata;
  };

export interface BaileysPendingInviteV4ClearResult {
  childGroupJid: string;
  participants: readonly {
    identityId: string;
    requestedJid: string;
    observed: GroupParticipantIdentityObservation;
    status: 'revoked' | 'already_absent';
  }[];
}

export interface BaileysPendingInviteV4ClearTarget {
  participantEvidence: GroupParticipantIdentityEvidence;
  requestedJid: string;
}

export class BaileysCommunityLinkPreconditionError extends Error {
  readonly probe: BaileysCommunityLinkReadiness;

  constructor(probe: BaileysCommunityLinkReadiness) {
    super(
      probe.blockers.length > 0
        ? probe.blockers.map((blocker) => blocker.message).join(' ')
        : 'Baileys community link prerequisites were not established.'
    );
    this.name = 'BaileysCommunityLinkPreconditionError';
    this.probe = probe;
  }
}

export class BaileysCommunitySubgroupCandidateParentPreconditionError extends Error {
  readonly probe: BaileysCommunitySubgroupCandidateParentReadiness;

  constructor(probe: BaileysCommunitySubgroupCandidateParentReadiness) {
    super(
      probe.blockers.length > 0
        ? probe.blockers.map((blocker) => blocker.message).join(' ')
        : 'Baileys community parent prerequisites were not established before subgroup candidate creation.'
    );
    this.name = 'BaileysCommunitySubgroupCandidateParentPreconditionError';
    this.probe = probe;
  }
}

export class BaileysCommunityMutationRowError extends Error {
  readonly operation: BaileysCommunityMutationOperation;
  readonly childGroupJid: string;
  readonly parentCommunityJid: string;
  readonly statusCode: number;
  readonly scope: 'group' | 'participant';
  readonly participantJid: string | undefined;

  constructor(input: {
    operation: BaileysCommunityMutationOperation;
    childGroupJid: string;
    parentCommunityJid: string;
    statusCode: number;
    scope?: 'group' | 'participant' | undefined;
    participantJid?: string | undefined;
  }) {
    const scope = input.scope ?? 'group';
    super(
      `WhatsApp rejected community ${input.operation} for ${input.childGroupJid} ` +
      `under ${input.parentCommunityJid} with ${scope}-row error ${input.statusCode}` +
      `${input.participantJid ? ` for ${input.participantJid}` : ''}.`
    );
    this.name = 'BaileysCommunityMutationRowError';
    this.operation = input.operation;
    this.childGroupJid = input.childGroupJid;
    this.parentCommunityJid = input.parentCommunityJid;
    this.statusCode = input.statusCode;
    this.scope = scope;
    this.participantJid = input.participantJid;
  }
}

export class BaileysPendingInviteV4ClearRowError extends Error {
  readonly childGroupJid: string;
  readonly participantJid: string;
  readonly statusCode: number;

  constructor(childGroupJid: string, participantJid: string, statusCode: number) {
    super(
      `WhatsApp rejected pending invite-v4 revocation for ${participantJid} ` +
      `in ${childGroupJid} with participant-row error ${statusCode}.`
    );
    this.name = 'BaileysPendingInviteV4ClearRowError';
    this.childGroupJid = childGroupJid;
    this.participantJid = participantJid;
    this.statusCode = statusCode;
  }
}

/**
 * Performs fresh reads on the exact socket that will own the mutation. WhatsApp
 * does not expose pending invite-v4 state through a server query: the Web client
 * helper reads its local IndexedDB. The probe reports that limitation instead of
 * substituting the unrelated membership-approval request list.
 */
export async function probeBaileysCommunityLinkReadiness(
  identityAddresses: ParticipantIdentityAuthority,
  socket: CommunityLinkSocket,
  childGroupJid: string,
  parentCommunityJid: string,
  expectedParticipantEvidence: readonly GroupParticipantIdentityEvidence[] = []
): Promise<BaileysCommunityLinkReadiness> {
  assertGroupJid(childGroupJid, 'childGroupJid');
  assertGroupJid(parentCommunityJid, 'parentCommunityJid');
  if (childGroupJid === parentCommunityJid) {
    throw new Error('A WhatsApp community cannot be linked as its own child group.');
  }
  const expectedEvidence = parseDistinctParticipantEvidence(expectedParticipantEvidence);
  const connectedEvidence = await resolveBaileysConnectedParticipantEvidence(
    identityAddresses,
    socket.user
  ).catch(() => undefined);
  const blockers: BaileysCommunityLinkProbeBlocker[] = [];
  if (!connectedEvidence) {
    blockers.push({
      code: 'connected_identity_unavailable',
      message: 'Baileys does not expose the connected account identity for community linking.'
    });
  }

  const childResult = await settledMetadata(socket, childGroupJid);
  const child = groupProbe(identityAddresses, childGroupJid, childResult, connectedEvidence);
  if (childResult.status === 'rejected') {
    blockers.push({
      code: 'child_metadata_unreadable',
      message: `Baileys could not read fresh child metadata for ${childGroupJid}: ${errorMessage(childResult.reason)}`
    });
  } else {
    if (normalizedJid(childResult.value.id) !== childGroupJid) {
      blockers.push({
        code: 'child_metadata_mismatch',
        message: `Baileys child metadata identified ${childResult.value.id || 'no group'}, not ${childGroupJid}.`
      });
    }
    if (childResult.value.isCommunity === true) {
      blockers.push({
        code: 'child_is_community',
        message: `${childGroupJid} is a community parent, not a standalone child group.`
      });
    }
    const linkedParent = normalizedJid(childResult.value.linkedParent);
    if (linkedParent && linkedParent !== parentCommunityJid) {
      blockers.push({
        code: 'child_linked_elsewhere',
        message: `${childGroupJid} is already linked to a different community ${linkedParent}.`
      });
    }
    const childSelf = connectedEvidence
      ? findBaileysParticipantByIdentityEvidence(identityAddresses, childResult.value, connectedEvidence)
      : undefined;
    if (!childSelf) {
      blockers.push({
        code: 'child_bot_not_participant',
        message: `The connected Baileys account is not a participant in child group ${childGroupJid}.`
      });
    } else if (!participantIsAdmin(childSelf)) {
      blockers.push({
        code: 'child_bot_not_admin',
        message: `The connected Baileys account is not an admin of child group ${childGroupJid}.`
      });
    }
  }

  const parentResult = await settledMetadata(socket, parentCommunityJid);
  const parent = groupProbe(identityAddresses, parentCommunityJid, parentResult, connectedEvidence);
  if (parentResult.status === 'rejected') {
    blockers.push({
      code: 'parent_metadata_unreadable',
      message: `Baileys could not read fresh parent metadata for ${parentCommunityJid}: ${errorMessage(parentResult.reason)}`
    });
  } else {
    if (normalizedJid(parentResult.value.id) !== parentCommunityJid) {
      blockers.push({
        code: 'parent_metadata_mismatch',
        message: `Baileys parent metadata identified ${parentResult.value.id || 'no group'}, not ${parentCommunityJid}.`
      });
    }
    if (parentResult.value.isCommunity !== true) {
      blockers.push({
        code: 'parent_not_community',
        message: `${parentCommunityJid} is not a WhatsApp community parent.`
      });
    }
    const parentSelf = connectedEvidence
      ? findBaileysParticipantByIdentityEvidence(identityAddresses, parentResult.value, connectedEvidence)
      : undefined;
    if (!parentSelf) {
      blockers.push({
        code: 'parent_bot_not_participant',
        message: `The connected Baileys account is not a participant in parent community ${parentCommunityJid}.`
      });
    } else if (!participantIsAdmin(parentSelf)) {
      blockers.push({
        code: 'parent_bot_not_admin',
        message: `The connected Baileys account is not an admin of parent community ${parentCommunityJid}.`
      });
    }
  }

  const observedExpectedIdentityIds = childResult.status === 'fulfilled'
    ? correlateMetadataParticipantIdentities(identityAddresses, childResult.value, expectedEvidence)
    : new Set<string>();
  const missingExpectedParticipantIdentityIds = expectedEvidence
    .filter((evidence) => !observedExpectedIdentityIds.has(evidence.identityId))
    .map((evidence) => evidence.identityId);
  if (missingExpectedParticipantIdentityIds.length > 0) {
    const missingLabels = expectedEvidence
      .filter((evidence) => missingExpectedParticipantIdentityIds.includes(evidence.identityId))
      .map((evidence) => `${evidence.identityId} (${evidence.providerTargets.baileys})`);
    blockers.push({
      code: 'required_participant_missing',
      message:
        `Fresh child metadata for ${childGroupJid} does not contain required participant` +
        `${missingLabels.length === 1 ? '' : 's'} ${missingLabels.join(', ')}.`
    });
  }
  return {
    observedAt: new Date().toISOString(),
    childGroupJid,
    parentCommunityJid,
    readyForMutation: blockers.length === 0,
    blockers,
    child,
    parent,
    expectedParticipantIdentities: expectedEvidence.map((evidence) => ({
      identityId: evidence.identityId,
      evidenceDigest: evidence.evidenceDigest,
      providerJid: evidence.providerTargets.baileys
    })),
    missingExpectedParticipantIdentityIds,
    pendingInviteV4: {
      serverQueryable: false,
      source: 'client_store_only'
    },
    ...(childResult.status === 'fulfilled' ? { childMetadata: childResult.value } : {}),
    ...(parentResult.status === 'fulfilled' ? { parentMetadata: parentResult.value } : {})
  };
}

export async function assertBaileysCommunityLinkReadiness(
  identityAddresses: ParticipantIdentityAuthority,
  socket: CommunityLinkSocket,
  childGroupJid: string,
  parentCommunityJid: string,
  expectedParticipantEvidence: readonly GroupParticipantIdentityEvidence[] = []
): Promise<BaileysCommunityLinkReady> {
  const probe = await probeBaileysCommunityLinkReadiness(
    identityAddresses,
    socket,
    childGroupJid,
    parentCommunityJid,
    expectedParticipantEvidence
  );
  if (!probe.readyForMutation || !probe.childMetadata || !probe.parentMetadata) {
    throw new BaileysCommunityLinkPreconditionError(probe);
  }
  return probe as BaileysCommunityLinkReady;
}

/**
 * Establishes the intended community on the exact socket before the irreversible
 * atomic community subgroup create. This prevents an invalid/stale parent
 * decision from producing a child under the wrong community.
 */
export async function assertBaileysCommunitySubgroupCandidateParentReadiness(
  identityAddresses: ParticipantIdentityAuthority,
  socket: CommunityLinkSocket,
  parentCommunityJid: string
): Promise<BaileysCommunitySubgroupCandidateParentReady> {
  assertGroupJid(parentCommunityJid, 'parentCommunityJid');
  const connectedEvidence = await resolveBaileysConnectedParticipantEvidence(
    identityAddresses,
    socket.user
  ).catch(() => undefined);
  const blockers: BaileysCommunityLinkProbeBlocker[] = [];
  if (!connectedEvidence) {
    blockers.push({
      code: 'connected_identity_unavailable',
      message: 'Baileys does not expose the connected account identity for subgroup candidate creation.'
    });
  }
  const parentResult = await settledMetadata(socket, parentCommunityJid);
  const parent = groupProbe(identityAddresses, parentCommunityJid, parentResult, connectedEvidence);
  if (parentResult.status === 'rejected') {
    blockers.push({
      code: 'parent_metadata_unreadable',
      message: `Baileys could not read fresh parent metadata for ${parentCommunityJid}: ${errorMessage(parentResult.reason)}`
    });
  } else {
    if (normalizedJid(parentResult.value.id) !== parentCommunityJid) {
      blockers.push({
        code: 'parent_metadata_mismatch',
        message: `Baileys parent metadata identified ${parentResult.value.id || 'no group'}, not ${parentCommunityJid}.`
      });
    }
    if (parentResult.value.isCommunity !== true) {
      blockers.push({
        code: 'parent_not_community',
        message: `${parentCommunityJid} is not a WhatsApp community parent.`
      });
    }
    const parentSelf = connectedEvidence
      ? findBaileysParticipantByIdentityEvidence(identityAddresses, parentResult.value, connectedEvidence)
      : undefined;
    if (!parentSelf) {
      blockers.push({
        code: 'parent_bot_not_participant',
        message: `The connected Baileys account is not a participant in parent community ${parentCommunityJid}.`
      });
    } else if (!participantIsAdmin(parentSelf)) {
      blockers.push({
        code: 'parent_bot_not_admin',
        message: `The connected Baileys account is not an admin of parent community ${parentCommunityJid}.`
      });
    }
  }
  const probe: BaileysCommunitySubgroupCandidateParentReadiness = {
    observedAt: new Date().toISOString(),
    parentCommunityJid,
    readyForCreation: blockers.length === 0,
    blockers,
    parent,
    ...(parentResult.status === 'fulfilled' ? { parentMetadata: parentResult.value } : {})
  };
  if (!probe.readyForCreation || !probe.parentMetadata) {
    throw new BaileysCommunitySubgroupCandidateParentPreconditionError(probe);
  }
  return probe as BaileysCommunitySubgroupCandidateParentReady;
}

export async function clearBaileysPendingInviteV4ForParticipants(
  identityAddresses: ParticipantIdentityAuthority,
  socket: CommunityLinkSocket,
  childGroupJid: string,
  participantEvidence: readonly GroupParticipantIdentityEvidence[]
): Promise<BaileysPendingInviteV4ClearResult> {
  return clearBaileysPendingInviteV4ForTargets(
    identityAddresses,
    socket,
    childGroupJid,
    participantEvidence.map((evidence) => ({
      participantEvidence: evidence,
      requestedJid: evidence.providerTargets.baileys
    }))
  );
}

export async function clearBaileysPendingInviteV4ForTargets(
  identityAddresses: ParticipantIdentityAuthority,
  socket: CommunityLinkSocket,
  childGroupJid: string,
  targets: readonly BaileysPendingInviteV4ClearTarget[]
): Promise<BaileysPendingInviteV4ClearResult> {
  assertGroupJid(childGroupJid, 'childGroupJid');
  const expectedTargets = parseDistinctPendingInviteV4Targets(identityAddresses, targets);
  if (expectedTargets.length === 0) {
    return { childGroupJid, participants: [] };
  }
  const requestedJids = expectedTargets.map((target) => target.requestedJid);
  const requestId = requiredRequestId(socket.generateMessageTag());
  const response = await socket.query(buildBaileysPendingInviteV4ClearIq({
    requestId,
    childGroupJid,
    participantJids: requestedJids
  }));
  return parseBaileysPendingInviteV4ClearResponse(identityAddresses, response, {
    requestId,
    childGroupJid,
    targets: expectedTargets
  });
}

export async function mutateBaileysCommunityGroup(
  socket: CommunityLinkSocket,
  operation: BaileysCommunityMutationOperation,
  childGroupJid: string,
  parentCommunityJid: string,
  hidden = false
): Promise<BaileysCommunityMutationResult> {
  assertGroupJid(childGroupJid, 'childGroupJid');
  assertGroupJid(parentCommunityJid, 'parentCommunityJid');
  if (childGroupJid === parentCommunityJid) {
    throw new Error('A WhatsApp community cannot be mutated as its own child group.');
  }
  const requestId = requiredRequestId(socket.generateMessageTag());
  const response = await socket.query(buildBaileysCommunityMutationIq({
    requestId,
    operation,
    childGroupJid,
    parentCommunityJid,
    hidden
  }));
  return parseBaileysCommunityMutationResponse(response, {
    requestId,
    operation,
    childGroupJid,
    parentCommunityJid
  });
}

export async function fetchBaileysCommunityLinkedGroupJids(
  socket: CommunityLinkSocket,
  parentCommunityJid: string
): Promise<BaileysCommunityLinkedGroupsReadResult> {
  assertGroupJid(parentCommunityJid, 'parentCommunityJid');
  const requestId = requiredRequestId(socket.generateMessageTag());
  const response = await socket.query(buildBaileysCommunityLinkedGroupsReadIq({
    requestId,
    parentCommunityJid
  }));
  return parseBaileysCommunityLinkedGroupsReadResponse(response, {
    requestId,
    parentCommunityJid
  });
}

export function buildBaileysCommunityLinkedGroupsReadIq(input: {
  requestId: string;
  parentCommunityJid: string;
}): BinaryNode {
  assertRequestId(input.requestId);
  assertGroupJid(input.parentCommunityJid, 'parentCommunityJid');
  return {
    tag: 'iq',
    attrs: {
      id: input.requestId,
      type: 'get',
      xmlns: 'w:g2',
      to: input.parentCommunityJid
    },
    content: [{ tag: 'sub_groups', attrs: {} }]
  };
}

export function parseBaileysCommunityLinkedGroupsReadResponse(
  value: unknown,
  expected: {
    requestId: string;
    parentCommunityJid: string;
  }
): BaileysCommunityLinkedGroupsReadResult {
  assertRequestId(expected.requestId);
  assertGroupJid(expected.parentCommunityJid, 'parentCommunityJid');
  const response = correlatedResultIq(
    value,
    expected.requestId,
    expected.parentCommunityJid,
    'community linked-groups read'
  );
  const subGroups = onlyChild(response, 'sub_groups', 'community linked-groups IQ result');
  assertNoAttributes(subGroups, 'community linked-groups result');
  const groupJids: string[] = [];
  for (const row of nodeChildren(subGroups, 'community linked-groups result')) {
    if (row.tag !== 'group') {
      throw new Error(`WhatsApp community linked-groups result returned unexpected ${row.tag} metadata.`);
    }
    assertOnlyAttributes(
      row,
      ['id', 'jid', 'subject', 'creation', 'creator', 'size', 's_t'],
      'community linked-groups row'
    );
    const id = row.attrs.id;
    const jid = row.attrs.jid;
    if ((!id && !jid) || (id && jid)) {
      throw new Error('WhatsApp community linked-groups row must identify exactly one group.');
    }
    const groupJid = normalizedLinkedGroupJid(jid ?? id!);
    if (groupJids.includes(groupJid)) {
      throw new Error(`WhatsApp community linked-groups result duplicated ${groupJid}.`);
    }
    for (const attribute of ['creation', 'size', 's_t'] as const) {
      const attributeValue = row.attrs[attribute];
      if (attributeValue !== undefined && !/^\d+$/.test(attributeValue)) {
        throw new Error(`WhatsApp community linked-groups row returned invalid ${attribute}.`);
      }
    }
    if (row.attrs.creator !== undefined) {
      assertUserJid(row.attrs.creator, 'community linked-groups creator JID');
    }
    // A sub_groups result projects membership through the exact group row JID.
    // WhatsApp may expand that row with ordinary group metadata; neither the
    // pinned Baileys reader nor whatsmeow's GroupLinkTarget parser treats those
    // children as part of the parent/child relation. Validate the node content
    // shape, but deliberately do not reinterpret or reject expansion metadata.
    nodeChildren(row, 'community linked-groups row');
    groupJids.push(groupJid);
  }
  return {
    parentCommunityJid: expected.parentCommunityJid,
    linkedGroupJids: groupJids
  };
}

export function buildBaileysCommunityMutationIq(input: {
  requestId: string;
  operation: BaileysCommunityMutationOperation;
  childGroupJid: string;
  parentCommunityJid: string;
  hidden?: boolean | undefined;
}): BinaryNode {
  assertRequestId(input.requestId);
  assertGroupJid(input.childGroupJid, 'childGroupJid');
  assertGroupJid(input.parentCommunityJid, 'parentCommunityJid');
  const group: BinaryNode = { tag: 'group', attrs: { jid: input.childGroupJid } };
  if (input.operation === 'link' && input.hidden) group.content = [{ tag: 'hidden_group', attrs: {} }];
  const mutation: BinaryNode = input.operation === 'link'
    ? {
        tag: 'links',
        attrs: {},
        content: [{
          tag: 'link',
          attrs: { link_type: 'sub_group' },
          content: [group]
        }]
      }
    : {
        tag: 'unlink',
        attrs: { unlink_type: 'sub_group' },
        content: [group]
      };
  return {
    tag: 'iq',
    attrs: {
      id: input.requestId,
      type: 'set',
      xmlns: 'w:g2',
      to: input.parentCommunityJid
    },
    content: [mutation]
  };
}

export function parseBaileysCommunityMutationResponse(
  value: unknown,
  expected: {
    requestId: string;
    operation: BaileysCommunityMutationOperation;
    childGroupJid: string;
    parentCommunityJid: string;
  }
): BaileysCommunityMutationResult {
  assertRequestId(expected.requestId);
  assertGroupJid(expected.childGroupJid, 'childGroupJid');
  assertGroupJid(expected.parentCommunityJid, 'parentCommunityJid');
  const response = correlatedResultIq(
    value,
    expected.requestId,
    expected.parentCommunityJid,
    `community ${expected.operation}`
  );
  const group = expected.operation === 'link'
    ? linkResultGroup(response)
    : unlinkResultGroup(response);
  const returnedChildJid = requiredAttribute(
    group,
    'jid',
    `community ${expected.operation} group result`
  );
  assertGroupJid(returnedChildJid, `community ${expected.operation} returned child JID`);
  if (returnedChildJid !== expected.childGroupJid) {
    throw new Error(
      `WhatsApp community ${expected.operation} returned child ${returnedChildJid}, ` +
      `not requested child ${expected.childGroupJid}.`
    );
  }
  assertOnlyAttributes(
    group,
    expected.operation === 'unlink'
      ? ['jid', 'error', 'remove_orphaned_members']
      : ['jid', 'error'],
    `community ${expected.operation} group result`
  );
  if (
    expected.operation === 'unlink' &&
    group.attrs.remove_orphaned_members !== undefined &&
    group.attrs.remove_orphaned_members !== 'true'
  ) {
    throw new Error('WhatsApp community unlink returned invalid remove_orphaned_members metadata.');
  }

  const rowError = group.attrs.error;
  if (rowError !== undefined) {
    const statusCode = strictStatusCode(rowError, `community ${expected.operation} group row`);
    const knownErrors = expected.operation === 'link'
      ? LINK_GROUP_ROW_ERROR_CODES
      : UNLINK_GROUP_ROW_ERROR_CODES;
    if (!knownErrors.has(statusCode)) {
      throw new Error(
        `WhatsApp community ${expected.operation} returned unknown group-row error ${statusCode}.`
      );
    }
    throw new BaileysCommunityMutationRowError({
      operation: expected.operation,
      childGroupJid: expected.childGroupJid,
      parentCommunityJid: expected.parentCommunityJid,
      statusCode
    });
  }

  const participantFailures = expected.operation === 'link'
    ? parseLinkParticipantFailures(group, expected)
    : parseUnlinkChildren(group);
  return {
    operation: expected.operation,
    childGroupJid: expected.childGroupJid,
    parentCommunityJid: expected.parentCommunityJid,
    participantFailures
  };
}

export function buildBaileysPendingInviteV4ClearIq(input: {
  requestId: string;
  childGroupJid: string;
  participantJids: readonly string[];
}): BinaryNode {
  assertRequestId(input.requestId);
  assertGroupJid(input.childGroupJid, 'childGroupJid');
  if (input.participantJids.length === 0) {
    throw new Error('Pending invite-v4 revocation requires at least one participant.');
  }
  const participantJids = uniqueJids(input.participantJids.map((jid) => {
    assertNumericUserJid(jid, 'pending invite-v4 participant JID');
    return normalizedJid(jid);
  }));
  return {
    tag: 'iq',
    attrs: {
      id: input.requestId,
      type: 'set',
      xmlns: 'w:g2',
      to: input.childGroupJid
    },
    content: [{
      tag: 'revoke',
      attrs: {},
      content: participantJids.map((jid) => ({
        tag: 'participant',
        attrs: { jid }
      }))
    }]
  };
}

export function parseBaileysPendingInviteV4ClearResponse(
  identityAddresses: ParticipantIdentityAuthority,
  value: unknown,
  expected: {
    requestId: string;
    childGroupJid: string;
    targets: readonly BaileysPendingInviteV4ClearTarget[];
  }
): BaileysPendingInviteV4ClearResult {
  assertRequestId(expected.requestId);
  assertGroupJid(expected.childGroupJid, 'childGroupJid');
  const expectedTargets = parseDistinctPendingInviteV4Targets(identityAddresses, expected.targets);
  const expectedEvidence = expectedTargets.map((target) => target.participantEvidence);
  const response = correlatedResultIq(
    value,
    expected.requestId,
    expected.childGroupJid,
    'pending invite-v4 revoke'
  );
  const revoke = onlyChild(response, 'revoke', 'pending invite-v4 revoke IQ result');
  assertNoAttributes(revoke, 'pending invite-v4 revoke result');
  const rows = nodeChildren(revoke, 'pending invite-v4 revoke result');
  if (rows.some((row) => row.tag !== 'participant')) {
    throw new Error('WhatsApp pending invite-v4 revoke returned unexpected child metadata.');
  }
  const statuses = new Map<string, {
    status: 'revoked' | 'already_absent';
    observed: GroupParticipantIdentityObservation;
  }>();
  for (const row of rows) {
    assertOnlyAttributes(
      row,
      ['jid', 'phone_number', 'username', 'error'],
      'pending invite-v4 revoke participant result'
    );
    if (nodeChildren(row, 'pending invite-v4 revoke participant result').length !== 0) {
      throw new Error('WhatsApp pending invite-v4 revoke participant returned unexpected children.');
    }
    const jid = requiredAttribute(row, 'jid', 'pending invite-v4 revoke participant result');
    assertNumericUserJid(jid, 'pending invite-v4 revoke returned participant JID');
    const phoneNumber = row.attrs.phone_number;
    if (phoneNumber !== undefined) {
      assertPhoneNumberJid(phoneNumber, 'pending invite-v4 revoke returned phone_number');
    }
    const observed: GroupParticipantIdentityObservation = {
      jid: normalizedJid(jid),
      ...(phoneNumber ? { phoneNumber: normalizedJid(phoneNumber) } : {})
    };
    const matchedEvidence = identityAddresses.correlateGroupParticipantEvidence(expectedEvidence, observed);
    if (statuses.has(matchedEvidence.identityId)) {
      throw new GroupParticipantIdentityCorrelationError(
        'duplicate_identity',
        `WhatsApp pending invite-v4 revoke duplicated authoritative identity ${matchedEvidence.identityId}.`
      );
    }
    const error = row.attrs.error;
    if (error === undefined) {
      statuses.set(matchedEvidence.identityId, { status: 'revoked', observed });
      continue;
    }
    const statusCode = strictStatusCode(error, 'pending invite-v4 revoke participant row');
    if (statusCode !== PENDING_INVITE_ALREADY_ABSENT_ERROR_CODE) {
      throw new BaileysPendingInviteV4ClearRowError(expected.childGroupJid, jid, statusCode);
    }
    statuses.set(matchedEvidence.identityId, { status: 'already_absent', observed });
  }
  if (statuses.size !== expectedEvidence.length) {
    throw new Error('WhatsApp pending invite-v4 revoke omitted one or more requested participants.');
  }
  return {
    childGroupJid: expected.childGroupJid,
    participants: expectedEvidence.map((evidence) => ({
      identityId: evidence.identityId,
      requestedJid: expectedTargets.find(
        (target) => target.participantEvidence.identityId === evidence.identityId
      )!.requestedJid,
      observed: statuses.get(evidence.identityId)!.observed,
      status: statuses.get(evidence.identityId)!.status
    }))
  };
}

export function isBaileysCommunityMutationRowError(
  error: unknown
): error is BaileysCommunityMutationRowError {
  return error instanceof BaileysCommunityMutationRowError;
}

export function isBaileysPendingInviteV4ClearRowError(
  error: unknown
): error is BaileysPendingInviteV4ClearRowError {
  return error instanceof BaileysPendingInviteV4ClearRowError;
}

export function isBaileysCommunityLinkPreconditionError(
  error: unknown
): error is BaileysCommunityLinkPreconditionError {
  return error instanceof BaileysCommunityLinkPreconditionError;
}

function linkResultGroup(response: BinaryNode): BinaryNode {
  const links = onlyChild(response, 'links', 'community link IQ result');
  assertNoAttributes(links, 'community link links container');
  const link = onlyChild(links, 'link', 'community link links container');
  assertOnlyAttributes(link, ['link_type'], 'community link result');
  if (link.attrs.link_type !== 'sub_group') {
    throw new Error('WhatsApp community link result omitted the sub_group link type.');
  }
  return onlyChild(link, 'group', 'community link result');
}

function unlinkResultGroup(response: BinaryNode): BinaryNode {
  const unlink = onlyChild(response, 'unlink', 'community unlink IQ result');
  assertOnlyAttributes(unlink, ['unlink_type'], 'community unlink result');
  if (unlink.attrs.unlink_type !== 'sub_group') {
    throw new Error('WhatsApp community unlink result omitted the sub_group unlink type.');
  }
  return onlyChild(unlink, 'group', 'community unlink result');
}

function parseLinkParticipantFailures(
  group: BinaryNode,
  expected: {
    operation: BaileysCommunityMutationOperation;
    childGroupJid: string;
    parentCommunityJid: string;
  }
): BaileysCommunityParticipantFailure[] {
  const failures: BaileysCommunityParticipantFailure[] = [];
  for (const child of nodeChildren(group, 'community link group result')) {
    if (child.tag === 'hidden_group') {
      assertNoAttributes(child, 'community link hidden_group result');
      if (nodeChildren(child, 'community link hidden_group result').length !== 0) {
        throw new Error('WhatsApp community link hidden_group result returned unexpected children.');
      }
      continue;
    }
    if (child.tag !== 'participant') {
      throw new Error(`WhatsApp community link result returned unexpected ${child.tag} child metadata.`);
    }
    assertOnlyAttributes(child, ['jid', 'error'], 'community link participant failure');
    const jid = requiredAttribute(child, 'jid', 'community link participant failure');
    assertUserJid(jid, 'community link participant failure JID');
    const errorCode = strictStatusCode(
      requiredAttribute(child, 'error', 'community link participant failure'),
      'community link participant failure'
    );
    if (errorCode === 429) {
      throw new BaileysCommunityMutationRowError({
        operation: expected.operation,
        childGroupJid: expected.childGroupJid,
        parentCommunityJid: expected.parentCommunityJid,
        statusCode: errorCode,
        scope: 'participant',
        participantJid: jid
      });
    }
    if (errorCode !== LINK_PARTICIPANT_ERROR_CODE) {
      throw new Error(`WhatsApp community link returned unknown participant error ${errorCode}.`);
    }
    if (nodeChildren(child, 'community link participant failure').length !== 0) {
      throw new Error('WhatsApp community link participant failure returned unexpected children.');
    }
    failures.push({ jid, errorCode: LINK_PARTICIPANT_ERROR_CODE });
  }
  return failures;
}

function parseUnlinkChildren(group: BinaryNode): readonly BaileysCommunityParticipantFailure[] {
  if (nodeChildren(group, 'community unlink group result').length !== 0) {
    throw new Error('WhatsApp community unlink result returned unexpected child metadata.');
  }
  return [];
}

async function settledMetadata(
  socket: CommunityLinkSocket,
  jid: string
): Promise<PromiseSettledResult<GroupMetadata>> {
  try {
    return { status: 'fulfilled', value: await socket.groupMetadata(jid) };
  } catch (reason) {
    const normalized = normalizeStructuredTransportRateLimitError(reason, {
      providerId: 'baileys',
      method: 'communityMetadataRead',
      outcome: 'rejected'
    });
    if (findTransportRateLimitError(normalized)) {
      throw normalized;
    }
    return { status: 'rejected', reason };
  }
}

function groupProbe(
  identityAddresses: ParticipantIdentityAuthority,
  requestedJid: string,
  result: PromiseSettledResult<GroupMetadata>,
  connectedEvidence: GroupParticipantIdentityEvidence | undefined
): BaileysCommunityLinkGroupProbe {
  if (result.status === 'rejected') {
    return {
      requestedJid,
      observedJid: null,
      subject: null,
      isCommunity: null,
      isCommunityAnnounce: null,
      linkedParent: null,
      addressingMode: null,
      joinApprovalMode: null,
      participants: [],
      botParticipantJid: null,
      botIsAdmin: null,
      botIsSuperAdmin: null,
      metadataError: errorMessage(result.reason)
    };
  }
  const metadata = result.value;
  const self = connectedEvidence
    ? findBaileysParticipantByIdentityEvidence(identityAddresses, metadata, connectedEvidence)
    : undefined;
  return {
    requestedJid,
    observedJid: normalizedJid(metadata.id) || null,
    subject: metadata.subject || null,
    isCommunity: metadata.isCommunity ?? null,
    isCommunityAnnounce: metadata.isCommunityAnnounce ?? null,
    linkedParent: normalizedJid(metadata.linkedParent) || null,
    addressingMode: metadata.addressingMode ?? null,
    joinApprovalMode: metadata.joinApprovalMode ?? null,
    participants: metadata.participants.map(observedParticipantIdentity),
    botParticipantJid: self ? normalizedJid(self.id) || null : null,
    botIsAdmin: self ? participantIsAdmin(self) : false,
    botIsSuperAdmin: self ? participantIsSuperAdmin(self) : false,
    metadataError: null
  };
}

function parseDistinctParticipantEvidence(
  values: readonly GroupParticipantIdentityEvidence[]
): GroupParticipantIdentityEvidence[] {
  const evidence = values.map((value) => groupParticipantIdentityEvidenceSchema.parse(value));
  const identityIds = new Set<string>();
  const baileysTargets = new Set<string>();
  for (const value of evidence) {
    if (identityIds.has(value.identityId)) {
      throw new GroupParticipantIdentityCorrelationError(
        'duplicate_identity',
        `Authoritative participant identity evidence duplicated identity ${value.identityId}.`
      );
    }
    if (baileysTargets.has(value.providerTargets.baileys)) {
      throw new GroupParticipantIdentityCorrelationError(
        'ambiguous_alias',
        `Baileys participant target ${value.providerTargets.baileys} belongs to multiple authoritative identities.`
      );
    }
    identityIds.add(value.identityId);
    baileysTargets.add(value.providerTargets.baileys);
  }
  return evidence;
}

function parseDistinctPendingInviteV4Targets(
  identityAddresses: ParticipantIdentityAuthority,
  values: readonly BaileysPendingInviteV4ClearTarget[]
): BaileysPendingInviteV4ClearTarget[] {
  const evidence = parseDistinctParticipantEvidence(
    values.map((value) => value.participantEvidence)
  );
  const byIdentityId = new Map(evidence.map((value) => [value.identityId, value]));
  const requestedJids = new Set<string>();
  return values.map((value) => {
    const participantEvidence = byIdentityId.get(value.participantEvidence.identityId)!;
    const requestedJid = normalizedJid(value.requestedJid);
    assertNumericUserJid(requestedJid, 'pending invite-v4 participant JID');
    const matched = identityAddresses.correlateGroupParticipantEvidence(
      [participantEvidence],
      { jid: requestedJid }
    );
    if (matched.identityId !== participantEvidence.identityId) {
      throw new GroupParticipantIdentityCorrelationError(
        'contradictory_aliases',
        `Pending invite-v4 target ${requestedJid} does not belong to identity ${participantEvidence.identityId}.`
      );
    }
    if (requestedJids.has(requestedJid)) {
      throw new GroupParticipantIdentityCorrelationError(
        'ambiguous_alias',
        `Pending invite-v4 target ${requestedJid} is duplicated across authoritative identities.`
      );
    }
    requestedJids.add(requestedJid);
    return { participantEvidence, requestedJid };
  });
}

function correlateMetadataParticipantIdentities(
  identityAddresses: ParticipantIdentityAuthority,
  metadata: GroupMetadata,
  evidence: readonly GroupParticipantIdentityEvidence[]
): Set<string> {
  const observedIdentityIds = new Set<string>();
  for (const participant of metadata.participants) {
    const observation = observedParticipantIdentity(participant);
    let matched: GroupParticipantIdentityEvidence;
    try {
      matched = identityAddresses.correlateGroupParticipantEvidence(evidence, observation);
    } catch (error) {
      if (
        error instanceof GroupParticipantIdentityCorrelationError
        && error.code === 'unknown_alias'
      ) {
        continue;
      }
      throw error;
    }
    if (observedIdentityIds.has(matched.identityId)) {
      throw new GroupParticipantIdentityCorrelationError(
        'duplicate_identity',
        `Fresh group metadata duplicated authoritative participant identity ${matched.identityId}.`
      );
    }
    observedIdentityIds.add(matched.identityId);
  }
  return observedIdentityIds;
}

function observedParticipantIdentity(
  participant: Pick<GroupParticipant, 'id' | 'lid' | 'phoneNumber'>
): GroupParticipantIdentityObservation {
  const jid = normalizedJid(participant.id);
  assertNumericUserJid(jid, 'group metadata participant JID');
  const lid = normalizedJid(participant.lid);
  if (lid && !/^\d+@lid$/.test(lid)) {
    throw new Error('Group metadata participant lid must be an exact numeric LID JID.');
  }
  const phoneNumber = normalizedJid(participant.phoneNumber);
  if (phoneNumber) {
    assertPhoneNumberJid(phoneNumber, 'group metadata participant phoneNumber');
  }
  return {
    jid,
    ...(lid ? { lid } : {}),
    ...(phoneNumber ? { phoneNumber } : {})
  };
}

export async function resolveBaileysConnectedParticipantEvidence(
  identityAddresses: ParticipantIdentityAuthority,
  contact: { id?: string | undefined; lid?: string | undefined; phoneNumber?: string | undefined } | undefined
): Promise<GroupParticipantIdentityEvidence> {
  const observation = connectedParticipantIdentityObservation(contact);
  const resolved = await identityAddresses.resolveStableIdentity(observation.jid, 'baileys');
  const evidence = await identityAddresses.resolveGroupParticipantEvidenceByIdentityId(resolved.identityId);
  const matched = identityAddresses.correlateGroupParticipantEvidence([evidence], observation);
  if (matched.identityId !== resolved.identityId) {
    throw new GroupParticipantIdentityCorrelationError(
      'contradictory_aliases',
      `Connected Baileys participant aliases resolved to conflicting identity ${matched.identityId}.`
    );
  }
  return evidence;
}

export function findBaileysParticipantByIdentityEvidence(
  identityAddresses: ParticipantIdentityAuthority,
  metadata: GroupMetadata,
  evidence: GroupParticipantIdentityEvidence
): GroupParticipant | undefined {
  const matches: GroupParticipant[] = [];
  for (const participant of metadata.participants) {
    try {
      identityAddresses.correlateGroupParticipantEvidence(
        [evidence],
        observedParticipantIdentity(participant)
      );
      matches.push(participant);
    } catch (error) {
      if (
        error instanceof GroupParticipantIdentityCorrelationError
        && error.code === 'unknown_alias'
      ) {
        continue;
      }
      throw error;
    }
  }
  if (matches.length > 1) {
    throw new GroupParticipantIdentityCorrelationError(
      'duplicate_identity',
      `Fresh group metadata duplicated connected participant identity ${evidence.identityId}.`
    );
  }
  return matches[0];
}

function participantIsAdmin(participant: GroupParticipant): boolean {
  return participant.admin === 'admin' ||
    participant.admin === 'superadmin' ||
    participant.isAdmin === true ||
    participant.isSuperAdmin === true;
}

function participantIsSuperAdmin(participant: GroupParticipant): boolean {
  return participant.admin === 'superadmin' || participant.isSuperAdmin === true;
}

function connectedParticipantIdentityObservation(
  contact: { id?: string | undefined; lid?: string | undefined; phoneNumber?: string | undefined } | undefined
): GroupParticipantIdentityObservation {
  const jid = normalizedJid(contact?.id ?? contact?.phoneNumber ?? contact?.lid);
  assertNumericUserJid(jid, 'connected Baileys participant JID');
  const lid = normalizedJid(contact?.lid);
  if (lid && !/^\d+@lid$/.test(lid)) {
    throw new Error('Connected Baileys participant lid must be an exact numeric LID JID.');
  }
  const phoneNumber = normalizedJid(contact?.phoneNumber);
  if (phoneNumber) {
    assertPhoneNumberJid(phoneNumber, 'connected Baileys participant phoneNumber');
  }
  return {
    jid,
    ...(lid ? { lid } : {}),
    ...(phoneNumber ? { phoneNumber } : {})
  };
}

function correlatedResultIq(
  value: unknown,
  requestId: string,
  expectedFromJid: string,
  label: string
): BinaryNode {
  const response = binaryNode(value, `${label} response`);
  if (response.tag !== 'iq') {
    throw new Error(`WhatsApp ${label} returned a non-IQ response.`);
  }
  if (response.attrs.id !== requestId) {
    throw new Error(`WhatsApp ${label} returned an uncorrelated IQ response.`);
  }
  if (response.attrs.from !== expectedFromJid) {
    throw new Error(`WhatsApp ${label} returned IQ from ${response.attrs.from ?? 'missing'}, not ${expectedFromJid}.`);
  }
  if (response.attrs.type !== 'result') {
    throw new Error(`WhatsApp ${label} returned IQ type ${response.attrs.type ?? 'missing'}, not result.`);
  }
  return response;
}

function normalizedJid(value: string | null | undefined): string {
  return String(value ?? '').trim()
    .replace(/^(\d+):\d+@s\.whatsapp\.net$/i, '$1@s.whatsapp.net')
    .replace(/^(\d+):\d+@lid$/i, '$1@lid');
}

function normalizedLinkedGroupJid(value: string): string {
  const normalized = normalizedJid(value);
  const jid = normalized.endsWith('@g.us') ? normalized : `${normalized}@g.us`;
  assertGroupJid(jid, 'community linked-groups returned group JID');
  return jid;
}

function uniqueJids(values: readonly string[]): string[] {
  return [...new Set(values.map(normalizedJid).filter(Boolean))].sort();
}

function binaryNode(value: unknown, label: string): BinaryNode {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} is not a binary node.`);
  }
  const candidate = value as Partial<BinaryNode>;
  if (typeof candidate.tag !== 'string' || !candidate.attrs || typeof candidate.attrs !== 'object') {
    throw new Error(`${label} is malformed.`);
  }
  return candidate as BinaryNode;
}

function onlyChild(node: BinaryNode, tag: string, label: string): BinaryNode {
  const children = nodeChildren(node, label);
  const matches = children.filter((child) => child.tag === tag);
  if (matches.length !== 1) {
    throw new Error(`${label} must contain exactly one ${tag} child.`);
  }
  if (children.some((child) => child.tag !== tag)) {
    throw new Error(`${label} returned unexpected child metadata.`);
  }
  return matches[0]!;
}

function nodeChildren(node: BinaryNode, label: string): BinaryNode[] {
  if (node.content === undefined) {
    return [];
  }
  if (!Array.isArray(node.content)) {
    throw new Error(`${label} returned non-node content.`);
  }
  return node.content.map((child, index) => binaryNode(child, `${label} child ${index}`));
}

function requiredAttribute(node: BinaryNode, attribute: string, label: string): string {
  const value = node.attrs[attribute];
  if (typeof value !== 'string' || !value) {
    throw new Error(`${label} is missing required ${attribute} metadata.`);
  }
  return value;
}

function assertNoAttributes(node: BinaryNode, label: string): void {
  assertOnlyAttributes(node, [], label);
}

function assertOnlyAttributes(node: BinaryNode, allowed: readonly string[], label: string): void {
  const unexpected = Object.keys(node.attrs).find((attribute) => !allowed.includes(attribute));
  if (unexpected) {
    throw new Error(`${label} returned unexpected ${unexpected} metadata.`);
  }
}

function strictStatusCode(value: string, label: string): number {
  if (!/^\d{3}$/.test(value)) {
    throw new Error(`${label} returned malformed error code ${value}.`);
  }
  return Number(value);
}

function requiredRequestId(value: string): string {
  assertRequestId(value);
  return value;
}

function assertRequestId(value: string): void {
  if (!value.trim()) {
    throw new Error('Baileys community operation requires a non-empty IQ request id.');
  }
}

function assertGroupJid(value: string, label: string): void {
  if (!/^[^@:\s]+@g\.us$/.test(value)) {
    throw new Error(`${label} must be an exact WhatsApp group JID.`);
  }
}

function assertPhoneNumberJid(value: string, label: string): void {
  if (!/^\d+@s\.whatsapp\.net$/.test(value)) {
    throw new Error(`${label} must be an authoritative PN JID.`);
  }
}

function assertNumericUserJid(value: string, label: string): void {
  if (!/^\d+@(s\.whatsapp\.net|lid)$/.test(value)) {
    throw new Error(`${label} must be an exact numeric WhatsApp user JID.`);
  }
}

function assertUserJid(value: string, label: string): void {
  if (!/^[^@\s]+@(s\.whatsapp\.net|lid)$/.test(value)) {
    throw new Error(`${label} must be an exact WhatsApp user JID.`);
  }
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
