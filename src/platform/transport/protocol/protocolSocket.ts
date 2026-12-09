import {
  getBinaryNodeChild,
  getBinaryNodeChildren,
  getBinaryNodeChildString,
  isLidUser,
  isPnUser,
  jidEncode,
  jidNormalizedUser,
  type ProtocolNode
} from './protocolNode';

/** A participant row of a group's server record. */
export interface ProtocolGroupParticipant {
  id: string;
  lid?: string | undefined;
  phoneNumber?: string | undefined;
  username?: string | undefined;
  admin?: 'admin' | 'superadmin' | null | undefined;
  isAdmin?: boolean | undefined;
  isSuperAdmin?: boolean | undefined;
}

/** A group's server record, as the `w:g2` interactive query returns it. */
export interface ProtocolGroupMetadata {
  id: string;
  notify?: string | undefined;
  addressingMode?: 'pn' | 'lid' | undefined;
  subject: string;
  subjectOwner?: string | undefined;
  subjectOwnerPn?: string | undefined;
  subjectTime?: number | undefined;
  size?: number | undefined;
  creation?: number | undefined;
  owner?: string | undefined;
  ownerPn?: string | undefined;
  desc?: string | undefined;
  descId?: string | undefined;
  descOwner?: string | undefined;
  descOwnerPn?: string | undefined;
  descTime?: number | undefined;
  linkedParent?: string | undefined;
  restrict?: boolean | undefined;
  announce?: boolean | undefined;
  isCommunity?: boolean | undefined;
  isCommunityAnnounce?: boolean | undefined;
  joinApprovalMode?: boolean | undefined;
  memberAddMode?: boolean | undefined;
  participants: ProtocolGroupParticipant[];
  ephemeralDuration?: number | undefined;
}

/** The account the protocol session is logged in as. */
export interface ProtocolSocketUser {
  id: string;
  lid?: string | undefined;
}

/**
 * The part of a WhatsApp session the runtime's own stanza code needs: send an `<iq>` it built and
 * receive the correlated result. Throws ProtocolIqError when WhatsApp answers with an error child.
 */
export interface ProtocolSocket {
  /** The provider the session belongs to, for error and identity attribution. */
  readonly providerId: 'baileys' | 'whatsmeow';
  readonly user: ProtocolSocketUser | undefined;
  generateMessageTag(): string;
  query(node: ProtocolNode, timeoutMs?: number): Promise<ProtocolNode>;
  groupMetadata(jid: string): Promise<ProtocolGroupMetadata>;
}

/** WhatsApp answered a request with an `<error code text>` child. */
export class ProtocolIqError extends Error {
  readonly code: number;
  readonly text: string;
  readonly node: ProtocolNode | undefined;

  constructor(code: number, text: string, node?: ProtocolNode) {
    super(text || 'Unknown error');
    this.name = 'ProtocolIqError';
    this.code = code;
    this.text = text;
    this.node = node;
  }
}

/** The status code of a WhatsApp IQ error, from this layer or from the former provider's error shape. */
export function protocolIqErrorCode(error: unknown): number | undefined {
  if (error instanceof ProtocolIqError) {
    return Number.isFinite(error.code) ? error.code : undefined;
  }
  if (error && typeof error === 'object') {
    const candidate = error as { isBoom?: unknown; data?: unknown };
    if (candidate.isBoom === true && typeof candidate.data === 'number') {
      return candidate.data;
    }
  }
  return undefined;
}

/** Throws when a response carries an `<error>` child, as WhatsApp Web does for any result. */
export function assertNodeErrorFree(node: ProtocolNode): void {
  const errorNode = getBinaryNodeChild(node, 'error');
  if (errorNode) {
    throw new ProtocolIqError(Number(errorNode.attrs.code), errorNode.attrs.text ?? '', node);
  }
}

export function groupMetadataQuery(jid: string): ProtocolNode {
  return {
    tag: 'iq',
    attrs: { type: 'get', xmlns: 'w:g2', to: jid },
    content: [{ tag: 'query', attrs: { request: 'interactive' } }]
  };
}

/** Reads a group's server record from an interactive `w:g2` query result. */
export function extractGroupMetadata(result: ProtocolNode): ProtocolGroupMetadata {
  const group = getBinaryNodeChild(result, 'group');
  if (!group) {
    const errorNode = getBinaryNodeChild(result, 'error');
    if (errorNode) {
      throw new ProtocolIqError(
        errorNode.attrs.code ? Number(errorNode.attrs.code) : 500,
        errorNode.attrs.text || 'group metadata query failed',
        errorNode
      );
    }
    throw new Error('Invalid group metadata response: missing <group> node');
  }
  if (!group.attrs.id) {
    throw new Error('Invalid group metadata response: missing group id');
  }
  const descChild = getBinaryNodeChild(group, 'description');
  let desc: string | undefined;
  let descId: string | undefined;
  let descOwner: string | undefined;
  let descOwnerPn: string | undefined;
  let descTime: number | undefined;
  if (descChild) {
    desc = getBinaryNodeChildString(descChild, 'body');
    descOwner = descChild.attrs.participant ? jidNormalizedUser(descChild.attrs.participant) : undefined;
    descOwnerPn = descChild.attrs.participant_pn ? jidNormalizedUser(descChild.attrs.participant_pn) : undefined;
    descTime = Number(descChild.attrs.t);
    descId = descChild.attrs.id;
  }
  const groupId = group.attrs.id.includes('@') ? group.attrs.id : jidEncode(group.attrs.id, 'g.us');
  const expiration = getBinaryNodeChild(group, 'ephemeral')?.attrs.expiration;
  return {
    id: groupId,
    notify: group.attrs.notify,
    addressingMode: group.attrs.addressing_mode === 'lid' ? 'lid' : 'pn',
    subject: group.attrs.subject ?? '',
    subjectOwner: group.attrs.s_o,
    subjectOwnerPn: group.attrs.s_o_pn,
    subjectTime: Number(group.attrs.s_t),
    size: group.attrs.size ? Number(group.attrs.size) : getBinaryNodeChildren(group, 'participant').length,
    creation: Number(group.attrs.creation),
    owner: group.attrs.creator ? jidNormalizedUser(group.attrs.creator) : undefined,
    ownerPn: group.attrs.creator_pn ? jidNormalizedUser(group.attrs.creator_pn) : undefined,
    desc,
    descId,
    descOwner,
    descOwnerPn,
    descTime,
    linkedParent: getBinaryNodeChild(group, 'linked_parent')?.attrs.jid || undefined,
    restrict: Boolean(getBinaryNodeChild(group, 'locked')),
    announce: Boolean(getBinaryNodeChild(group, 'announcement')),
    isCommunity: Boolean(getBinaryNodeChild(group, 'parent')),
    isCommunityAnnounce: Boolean(getBinaryNodeChild(group, 'default_sub_group')),
    joinApprovalMode: Boolean(getBinaryNodeChild(group, 'membership_approval_mode')),
    memberAddMode: getBinaryNodeChildString(group, 'member_add_mode') === 'all_member_add',
    participants: getBinaryNodeChildren(group, 'participant').map(({ attrs }) => ({
      id: attrs.jid ?? '',
      phoneNumber: isLidUser(attrs.jid) && isPnUser(attrs.phone_number) ? attrs.phone_number : undefined,
      lid: isPnUser(attrs.jid) && isLidUser(attrs.lid) ? attrs.lid : undefined,
      username: attrs.participant_username || attrs.username || undefined,
      admin: (attrs.type || null) as ProtocolGroupParticipant['admin']
    })),
    ephemeralDuration: expiration ? Number(expiration) : undefined
  };
}
