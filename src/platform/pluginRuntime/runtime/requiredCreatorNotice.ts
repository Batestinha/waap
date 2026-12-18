import { createHash } from 'node:crypto';
import type { TranslateFn } from '../../../../packages/plugin-sdk/src/i18n';
import type { TransportCommunityLinkPreconditionReason } from '../../transport/transportErrors';
import type { CreatedGroupParticipantResult, ManagedCommunitySubgroup, TransportAdapter } from '../../transport/transportTypes';
import type { IdentityAddressService } from '../../identity/identityAddressService';

/**
 * Core API 0.3.103: when a managed subgroup is created for a person (its required creator) and WhatsApp did not let the
 * bot add them, the host tells that person privately what happened and how to join, once per group, person and
 * outcome, in their language. Plugins no longer send this themselves.
 */
export type RequiredCreatorNoticeKind =
  | 'invite_pending'
  | 'privacy_action_required'
  | 'privacy_invite_delivery_uncertain'
  | 'provider_rejection'
  | 'outcome_ambiguous'
  | 'direct_add_not_observed';

/** In order: the first status found among the participants decides the notice. */
const KINDS: readonly RequiredCreatorNoticeKind[] = [
  'invite_pending', 'privacy_action_required', 'privacy_invite_delivery_uncertain',
  'provider_rejection', 'outcome_ambiguous', 'direct_add_not_observed'
];

const KEYS: Record<RequiredCreatorNoticeKind, string> = {
  invite_pending: 'core.subgroup.creatorNotice.invitePending',
  privacy_action_required: 'core.subgroup.creatorNotice.privacy',
  privacy_invite_delivery_uncertain: 'core.subgroup.creatorNotice.inviteUncertain',
  provider_rejection: 'core.subgroup.creatorNotice.rejected',
  outcome_ambiguous: 'core.subgroup.creatorNotice.unconfirmed',
  direct_add_not_observed: 'core.subgroup.creatorNotice.notSeen'
};

/**
 * Which notice a blocked creator step calls for, from the outcome persisted for the participants and the reason the
 * step was blocked. Undefined when nothing needs the person to act (the host is still waiting for WhatsApp).
 */
export function requiredCreatorNoticeKind(
  participants: Record<string, CreatedGroupParticipantResult>,
  reason: TransportCommunityLinkPreconditionReason
): RequiredCreatorNoticeKind | undefined {
  const statuses = new Set(Object.values(participants).map(row => row.requiredCreatorMembershipStatus));
  const kind = KINDS.find(candidate => statuses.has(candidate));
  if (reason === 'invite_pending') return kind === 'invite_pending' ? kind : undefined;
  if (reason === 'creator_action_required') return kind && kind !== 'invite_pending' ? kind : undefined;
  return undefined;
}

export function requiredCreatorNoticeIdempotencyKey(chatId: string, identityId: string, kind: RequiredCreatorNoticeKind): string {
  const digest = createHash('sha256').update(chatId.trim()).update('\0').update(identityId.trim()).update('\0').update(kind).digest('hex');
  return `core:subgroup-creator-notice:v1:${digest}`;
}

export interface RequiredCreatorNoticeDeps {
  transport: Pick<TransportAdapter, 'sendText' | 'getGroupInviteCode'>;
  identityAddresses: Pick<IdentityAddressService, 'resolveStableIdentityById'>;
  translatorForIdentity: (identityId: string, scopeId?: string | undefined) => Promise<TranslateFn>;
}

export type RequiredCreatorNoticeResult =
  | { status: 'sent'; kind: RequiredCreatorNoticeKind }
  | { status: 'skipped'; reason: 'nothing_to_do' | 'no_join_link' };

/** Sends the notice for a blocked creator step; the transport's idempotency key keeps it to one message. */
export async function notifyRequiredCreator(deps: RequiredCreatorNoticeDeps, input: {
  scopeId?: string | undefined;
  created: ManagedCommunitySubgroup;
  reason: TransportCommunityLinkPreconditionReason;
}): Promise<RequiredCreatorNoticeResult> {
  // The creator's own row when the transport recorded it; otherwise any row carrying a creator outcome.
  const own = input.created.participants[input.created.requiredCreator.participantWid];
  const kind = requiredCreatorNoticeKind(own ? { [input.created.requiredCreator.participantWid]: own } : input.created.participants, input.reason);
  const identityId = input.created.requiredCreator.identityId.trim();
  if (!kind || !identityId) return { status: 'skipped', reason: 'nothing_to_do' };
  const link = await joinLink(deps.transport, input.created.chatId);
  // Without a link only a WhatsApp invitation (already on its way) helps the person.
  if (!link && kind !== 'invite_pending') return { status: 'skipped', reason: 'no_join_link' };
  const [address, t] = await Promise.all([
    deps.identityAddresses.resolveStableIdentityById(identityId),
    deps.translatorForIdentity(identityId, input.scopeId)
  ]);
  const key = kind === 'invite_pending' && !link ? `${KEYS[kind]}NoLink` : KEYS[kind];
  const text = t(key, { title: input.created.title, link: link ?? '' });
  await deps.transport.sendText(address.deliveryChatId, text, {
    idempotencyKey: requiredCreatorNoticeIdempotencyKey(input.created.chatId, identityId, kind)
  });
  return { status: 'sent', kind };
}

async function joinLink(transport: Pick<TransportAdapter, 'getGroupInviteCode'>, chatId: string): Promise<string | undefined> {
  try {
    const code = (await transport.getGroupInviteCode(chatId))?.trim();
    if (!code) return undefined;
    return code.startsWith('http') ? code : `https://chat.whatsapp.com/${code}`;
  } catch {
    // An invitation WhatsApp already sent still works without the reusable link.
    return undefined;
  }
}
