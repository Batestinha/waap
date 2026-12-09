import type { ProtocolNode as BinaryNode } from './protocolNode';
import {
  groupParticipantIdentityEvidenceSchema,
  GroupParticipantIdentityCorrelationError,
  type GroupParticipantIdentityEvidence,
  type GroupParticipantIdentityObservation
} from '../../identity/groupParticipantIdentityEvidence';
import type { IdentityAddressService } from '../../identity/identityAddressService';

const GROUP_SERVER_JID = '@g.us';

type ParticipantIdentityAuthority = Pick<
  IdentityAddressService,
  'correlateGroupParticipantEvidence'
>;

export interface CommunityCandidateInviteEvidence {
  code: string;
  expiration: string;
}

export interface CommunityCandidateCreatorOutcome {
  identityId: string;
  evidenceDigest: string;
  requestedJid: string;
  acceptedAtCreation: boolean;
  observation: GroupParticipantIdentityObservation | null;
  errorCode: number | null;
  invite: CommunityCandidateInviteEvidence | null;
  addRequest: CommunityCandidateInviteEvidence | null;
}

export interface CommunityCandidateCreateResult {
  groupJid: string;
  subject: string | null;
  creatorOutcome: CommunityCandidateCreatorOutcome;
}

export interface CommunityCandidateCreatedEnvelope {
  groupJid: string;
  subject: string | null;
}

/**
 * WhatsApp returned an exact created group, but its participant outcome could
 * not be accepted. Callers must checkpoint this child instead of treating the
 * operation as an unlocated pre-create failure and creating a duplicate.
 */
export class CommunityCandidateCreatedResponseError extends Error {
  readonly cause: unknown;

  constructor(
    readonly created: CommunityCandidateCreatedEnvelope,
    cause: unknown
  ) {
    super(
      `WhatsApp created community subgroup ${created.groupJid}, but its creator outcome was invalid: ` +
      `${cause instanceof Error ? cause.message : String(cause)}`
    );
    this.name = 'CommunityCandidateCreatedResponseError';
    this.cause = cause;
  }
}

export function buildCommunityCandidateCreateIq(input: {
  requestId: string;
  subject: string;
  createKey: string;
  parentCommunityJid: string;
  creatorEvidence: GroupParticipantIdentityEvidence;
  membershipApprovalMode?: boolean | undefined;
  hidden?: boolean | undefined;
  privacyToken?: Uint8Array | undefined;
}): BinaryNode {
  assertNonEmpty(input.requestId, 'request id');
  assertNonEmpty(input.subject, 'subject');
  assertNonEmpty(input.createKey, 'create key');
  assertGroupJid(input.parentCommunityJid, 'parent community JID');
  const creatorEvidence = groupParticipantIdentityEvidenceSchema.parse(input.creatorEvidence);
  const requestedJid = creatorEvidence.providerTargets.baileys;
  assertPhoneNumberJid(requestedJid, 'authoritative creator target');
  const privacyToken = input.privacyToken;
  if (privacyToken !== undefined && privacyToken.byteLength === 0) {
    throw new Error('Community candidate privacy token must not be empty.');
  }

  const participant: BinaryNode = {
    tag: 'participant',
    attrs: { jid: requestedJid },
    ...(privacyToken
      ? {
          content: [{
            tag: 'privacy',
            attrs: {},
            content: Buffer.from(privacyToken)
          }]
        }
      : {})
  };
  return {
    tag: 'iq',
    attrs: {
      id: input.requestId,
      type: 'set',
      xmlns: 'w:g2',
      to: GROUP_SERVER_JID
    },
    content: [{
      tag: 'create',
      attrs: {
        subject: input.subject,
        key: input.createKey
      },
      content: [
        participant,
        {
          tag: 'linked_parent',
          attrs: { jid: input.parentCommunityJid }
        },
        ...(input.hidden ? [{ tag: 'hidden_group', attrs: {} }] : []),
        ...(input.membershipApprovalMode ? [{
          tag: 'membership_approval_mode', attrs: {}, content: [{ tag: 'group_join', attrs: { state: 'on' } }]
        }] : [])
      ]
    }]
  };
}

export function parseCommunityCandidateCreateResponse(
  identityAddresses: ParticipantIdentityAuthority,
  value: unknown,
  expected: {
    requestId: string;
    subject: string;
    creatorEvidence: GroupParticipantIdentityEvidence;
  }
): CommunityCandidateCreateResult {
  assertNonEmpty(expected.requestId, 'request id');
  assertNonEmpty(expected.subject, 'subject');
  const creatorEvidence = groupParticipantIdentityEvidenceSchema.parse(expected.creatorEvidence);
  const response = binaryNode(value, 'community candidate create response');
  if (response.tag !== 'iq') {
    throw new Error('WhatsApp community candidate create returned a non-IQ response.');
  }
  if (response.attrs.id !== expected.requestId) {
    throw new Error('WhatsApp community candidate create returned an uncorrelated IQ response.');
  }
  if (response.attrs.type !== 'result') {
    throw new Error(
      `WhatsApp community candidate create returned IQ type ${response.attrs.type ?? 'missing'}, not result.`
    );
  }
  if (response.attrs.from !== GROUP_SERVER_JID) {
    throw new Error(
      `WhatsApp community candidate create returned IQ from ${response.attrs.from ?? 'missing'}, not ${GROUP_SERVER_JID}.`
    );
  }
  const groupSelection = exactlyOneChild(
    response,
    'group',
    'community candidate create IQ result'
  );
  const group = groupSelection.child;
  const groupJid = normalizedGroupJid(
    requiredAttribute(group, 'id', 'community candidate create group result')
  );
  const createdEnvelope = {
    groupJid,
    subject: typeof group.attrs.subject === 'string' ? group.attrs.subject : null
  } satisfies CommunityCandidateCreatedEnvelope;
  try {
    if (groupSelection.deferredSiblingError) {
      throw groupSelection.deferredSiblingError;
    }
    const children = nodeChildren(group, 'community candidate create group result');

    let matchedCreator: ParsedParticipantRow | undefined;
    for (const child of children.filter((candidate) => candidate.tag === 'participant')) {
      const participant = parseParticipantRow(child);
      try {
        const matched = identityAddresses.correlateGroupParticipantEvidence(
          [creatorEvidence],
          participant.observation
        );
        if (matched.identityId !== creatorEvidence.identityId) {
          throw new GroupParticipantIdentityCorrelationError(
            'contradictory_aliases',
            `Community candidate creator row resolved to conflicting identity ${matched.identityId}.`
          );
        }
      } catch (error) {
        if (
          error instanceof GroupParticipantIdentityCorrelationError
          && error.code === 'unknown_alias'
        ) {
          continue;
        }
        throw error;
      }
      if (matchedCreator) {
        throw new GroupParticipantIdentityCorrelationError(
          'duplicate_identity',
          `WhatsApp community candidate create duplicated creator identity ${creatorEvidence.identityId}.`
        );
      }
      matchedCreator = participant;
    }

    return {
      ...createdEnvelope,
      creatorOutcome: {
        identityId: creatorEvidence.identityId,
        evidenceDigest: creatorEvidence.evidenceDigest,
        requestedJid: creatorEvidence.providerTargets.baileys,
        acceptedAtCreation: matchedCreator !== undefined && (
          matchedCreator.errorCode === null || matchedCreator.errorCode === 200
        ),
        observation: matchedCreator?.observation ?? null,
        errorCode: matchedCreator?.errorCode ?? null,
        invite: matchedCreator?.invite ?? null,
        addRequest: matchedCreator?.addRequest ?? null
      }
    };
  } catch (error) {
    if (error instanceof CommunityCandidateCreatedResponseError) {
      throw error;
    }
    throw new CommunityCandidateCreatedResponseError(createdEnvelope, error);
  }
}

interface ParsedParticipantRow {
  observation: GroupParticipantIdentityObservation;
  errorCode: number | null;
  invite: CommunityCandidateInviteEvidence | null;
  addRequest: CommunityCandidateInviteEvidence | null;
}

function parseParticipantRow(row: BinaryNode): ParsedParticipantRow {
  const jid = normalizeUserJid(
    requiredAttribute(row, 'jid', 'community candidate create participant result')
  );
  assertNumericUserJid(jid, 'community candidate create participant JID');
  const lid = optionalNormalizedAttribute(row, 'lid');
  if (lid !== undefined) {
    assertLidJid(lid, 'community candidate create participant lid');
  }
  const phoneNumber = optionalNormalizedAttribute(row, 'phone_number');
  if (phoneNumber !== undefined) {
    assertPhoneNumberJid(phoneNumber, 'community candidate create participant phone_number');
  }
  const errorCode = row.attrs.error === undefined
    ? null
    : strictStatusCode(row.attrs.error, 'community candidate create participant row');
  const children = nodeChildren(row, 'community candidate create participant result');
  const inviteChildren = children.filter((child) => child.tag === 'invite');
  const addRequestChildren = children.filter((child) => child.tag === 'add_request');
  if (inviteChildren.length > 1 || addRequestChildren.length > 1) {
    throw new Error('WhatsApp community candidate creator duplicated invite evidence.');
  }
  const attributeInvite = parseAttributeInvite(row);
  if (attributeInvite && inviteChildren.length > 0) {
    throw new Error('WhatsApp community candidate creator duplicated invite evidence across attributes and children.');
  }
  const invite = inviteChildren[0]
    ? parseInviteNode(inviteChildren[0], 'invite')
    : attributeInvite;
  const addRequest = addRequestChildren[0]
    ? parseInviteNode(addRequestChildren[0], 'add_request')
    : null;
  if ((invite || addRequest) && errorCode !== 403) {
    throw new Error(
      'WhatsApp community candidate creator returned invite evidence without privacy-rejection status 403.'
    );
  }
  return {
    observation: {
      jid,
      ...(lid ? { lid } : {}),
      ...(phoneNumber ? { phoneNumber } : {})
    },
    errorCode,
    invite,
    addRequest
  };
}

function parseAttributeInvite(row: BinaryNode): CommunityCandidateInviteEvidence | null {
  const code = row.attrs.invite_code;
  const expiration = row.attrs.invite_code_exp;
  if (code === undefined && expiration === undefined) {
    return null;
  }
  if (!code || !expiration) {
    throw new Error('WhatsApp community candidate creator returned incomplete invite attributes.');
  }
  assertUnixTimestamp(expiration, 'community candidate creator invite expiration');
  return { code, expiration };
}

function parseInviteNode(
  node: BinaryNode,
  tag: 'invite' | 'add_request'
): CommunityCandidateInviteEvidence {
  // Validate any provider expansion children structurally without interpreting
  // them as identity or delivery evidence.
  nodeChildren(node, `community candidate creator ${tag}`);
  const code = requiredAttribute(node, 'code', `community candidate creator ${tag}`);
  const expiration = requiredAttribute(node, 'expiration', `community candidate creator ${tag}`);
  assertUnixTimestamp(expiration, `community candidate creator ${tag} expiration`);
  return { code, expiration };
}

function binaryNode(value: unknown, label: string): BinaryNode {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new Error(`${label} is not a binary node.`);
  }
  const candidate = value as Partial<BinaryNode>;
  if (typeof candidate.tag !== 'string' || !candidate.attrs || typeof candidate.attrs !== 'object') {
    throw new Error(`${label} is malformed.`);
  }
  if (Object.values(candidate.attrs).some((attribute) => typeof attribute !== 'string')) {
    throw new Error(`${label} contains malformed attributes.`);
  }
  return candidate as BinaryNode;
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

function exactlyOneChild(
  node: BinaryNode,
  tag: string,
  label: string
): { child: BinaryNode; deferredSiblingError?: Error | undefined } {
  // No content and an empty child list read the same: decoders differ on which one they return.
  const content = node.content === undefined ? [] : node.content;
  if (!Array.isArray(content)) {
    throw new Error(`${label} returned non-node content.`);
  }
  const parsed: BinaryNode[] = [];
  const rawMatches: BinaryNode[] = [];
  let deferredSiblingError: Error | undefined;
  for (const [index, rawChild] of content.entries()) {
    if (
      rawChild
      && typeof rawChild === 'object'
      && !Array.isArray(rawChild)
      && (rawChild as { tag?: unknown }).tag === tag
    ) {
      rawMatches.push(rawChild as BinaryNode);
      try {
        binaryNode(rawChild, `${label} child ${index}`);
      } catch (error) {
        deferredSiblingError ??= error instanceof Error ? error : new Error(String(error));
      }
      continue;
    }
    try {
      parsed.push(binaryNode(rawChild, `${label} child ${index}`));
    } catch (error) {
      deferredSiblingError ??= error instanceof Error ? error : new Error(String(error));
    }
  }
  const matches = [
    ...rawMatches,
    ...parsed.filter((child) => child.tag === tag)
  ];
  if (matches.length !== 1) {
    throw new Error(`${label} must contain exactly one ${tag} child.`);
  }
  return {
    child: matches[0]!,
    ...(deferredSiblingError ? { deferredSiblingError } : {})
  };
}

function requiredAttribute(node: BinaryNode, attribute: string, label: string): string {
  const value = node.attrs[attribute];
  if (typeof value !== 'string' || !value) {
    throw new Error(`${label} is missing required ${attribute} metadata.`);
  }
  return value;
}

function optionalNormalizedAttribute(node: BinaryNode, attribute: string): string | undefined {
  const value = node.attrs[attribute];
  return value === undefined ? undefined : normalizeUserJid(value);
}

function normalizedGroupJid(value: string): string {
  const normalized = value.trim();
  const groupJid = normalized.endsWith('@g.us') ? normalized : `${normalized}@g.us`;
  if (!/^\d+@g\.us$/.test(groupJid)) {
    throw new Error('WhatsApp community candidate create returned an invalid group JID.');
  }
  return groupJid;
}

function normalizeUserJid(value: string): string {
  return value.trim()
    .replace(/^(\d+):\d+@s\.whatsapp\.net$/i, '$1@s.whatsapp.net')
    .replace(/^(\d+):\d+@lid$/i, '$1@lid');
}

function strictStatusCode(value: string, label: string): number {
  if (!/^[1-5]\d{2}$/.test(value)) {
    throw new Error(`${label} returned malformed error code ${value}.`);
  }
  return Number(value);
}

function assertUnixTimestamp(value: string, label: string): void {
  if (!/^\d+$/.test(value)) {
    throw new Error(`${label} must be a Unix timestamp.`);
  }
}

function assertPhoneNumberJid(value: string, label: string): void {
  if (!/^\d{7,15}@s\.whatsapp\.net$/.test(value)) {
    throw new Error(`${label} must be an authoritative PN JID.`);
  }
}

function assertGroupJid(value: string, label: string): void {
  if (!/^[^\s@]+@g\.us$/.test(value)) {
    throw new Error(`${label} must be an exact WhatsApp group JID.`);
  }
}

function assertLidJid(value: string, label: string): void {
  if (!/^\d{1,30}@lid$/.test(value)) {
    throw new Error(`${label} must be an authoritative LID JID.`);
  }
}

function assertNumericUserJid(value: string, label: string): void {
  if (!/^\d+@(s\.whatsapp\.net|lid)$/.test(value)) {
    throw new Error(`${label} must be an exact numeric WhatsApp user JID.`);
  }
}

function assertNonEmpty(value: string, label: string): void {
  if (!value.trim()) {
    throw new Error(`Community candidate ${label} must not be empty.`);
  }
}
