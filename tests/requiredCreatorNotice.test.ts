import { describe, expect, it, vi } from 'vitest';
import {
  notifyRequiredCreator,
  requiredCreatorNoticeIdempotencyKey,
  requiredCreatorNoticeKind
} from '../src/platform/pluginRuntime/runtime/requiredCreatorNotice';
import { CORE_EN_MESSAGES } from '../src/platform/i18n/defaultCatalog';
import type { CreatedGroupParticipantResult, ManagedCommunitySubgroup } from '../src/platform/transport/transportTypes';

const participant = (status: CreatedGroupParticipantResult['requiredCreatorMembershipStatus']): CreatedGroupParticipantResult =>
  ({ isGroupCreator: false, isInviteV4Sent: false, requiredCreatorMembershipStatus: status }) as CreatedGroupParticipantResult;

const created = (status: CreatedGroupParticipantResult['requiredCreatorMembershipStatus']): ManagedCommunitySubgroup => ({
  chatId: '120363000000000001@g.us',
  title: 'Climbing in Sintra',
  participants: { '351900000001@s.whatsapp.net': participant(status) },
  requiredCreator: { identityId: 'identity-1', participantWid: '351900000001@s.whatsapp.net', evidenceDigest: 'digest' }
});

/** Renders core keys from the English catalog, as the real translator does for an English speaker. */
const english = (key: string, params: Record<string, unknown> = {}) =>
  (CORE_EN_MESSAGES[key.replace(/^core\./, '')] ?? key).replace(/\{(\w+)\}/g, (_, name: string) => String(params[name] ?? ''));

function deps(inviteCode: string | null | Error) {
  const sendText = vi.fn(async (_dest: string, _text: string) => ({ messageId: 'm1' }));
  return {
    sendText,
    deps: {
      transport: {
        sendText,
        getGroupInviteCode: vi.fn(async () => { if (inviteCode instanceof Error) throw inviteCode; return inviteCode; })
      },
      identityAddresses: { resolveStableIdentityById: vi.fn(async () => ({ deliveryChatId: '351900000001@s.whatsapp.net' })) },
      translatorForIdentity: vi.fn(async () => english)
    } as unknown as Parameters<typeof notifyRequiredCreator>[0]
  };
}

describe('host notice to a required creator the bot could not add (Core API 0.3.103)', () => {
  it('picks the notice from the persisted outcome and the blocked reason', () => {
    const parts = (status: CreatedGroupParticipantResult['requiredCreatorMembershipStatus']) => created(status).participants;
    expect(requiredCreatorNoticeKind(parts('invite_pending'), 'invite_pending')).toBe('invite_pending');
    expect(requiredCreatorNoticeKind(parts('privacy_action_required'), 'creator_action_required')).toBe('privacy_action_required');
    expect(requiredCreatorNoticeKind(parts('direct_add_not_observed'), 'creator_action_required')).toBe('direct_add_not_observed');
    // Waiting on WhatsApp, or a reason that does not match the outcome: nothing to tell the person.
    expect(requiredCreatorNoticeKind(parts('direct_add_pending'), 'creator_membership_pending')).toBeUndefined();
    expect(requiredCreatorNoticeKind(parts('invite_pending'), 'creator_action_required')).toBeUndefined();
    expect(requiredCreatorNoticeKind(parts('privacy_action_required'), 'invite_pending')).toBeUndefined();
  });

  it('sends the join link privately, once per group, person and outcome', async () => {
    const { deps: d, sendText } = deps('AbCdEf123');
    await expect(notifyRequiredCreator(d, { unitId: 'unit-1', created: created('privacy_action_required'), reason: 'creator_action_required' }))
      .resolves.toEqual({ status: 'sent', kind: 'privacy_action_required' });
    expect(d.translatorForIdentity).toHaveBeenCalledWith('identity-1', 'unit-1');
    expect(sendText).toHaveBeenCalledWith('351900000001@s.whatsapp.net',
      expect.stringContaining('“Climbing in Sintra”. Join with this link: https://chat.whatsapp.com/AbCdEf123'),
      { idempotencyKey: requiredCreatorNoticeIdempotencyKey('120363000000000001@g.us', 'identity-1', 'privacy_action_required') });
    expect(requiredCreatorNoticeIdempotencyKey(' 120363000000000001@g.us', 'identity-1 ', 'privacy_action_required'))
      .toBe(requiredCreatorNoticeIdempotencyKey('120363000000000001@g.us', 'identity-1', 'privacy_action_required'));
    expect(requiredCreatorNoticeIdempotencyKey('120363000000000001@g.us', 'identity-1', 'outcome_ambiguous'))
      .not.toBe(requiredCreatorNoticeIdempotencyKey('120363000000000001@g.us', 'identity-1', 'privacy_action_required'));
  });

  it("reads the creator's own row before any other", async () => {
    const group = created('privacy_action_required');
    group.participants['351900000002@s.whatsapp.net'] = participant('invite_pending');
    const { deps: d } = deps('AbCdEf123');
    await expect(notifyRequiredCreator(d, { created: group, reason: 'invite_pending' }))
      .resolves.toEqual({ status: 'skipped', reason: 'nothing_to_do' });
    await expect(notifyRequiredCreator(d, { created: group, reason: 'creator_action_required' }))
      .resolves.toEqual({ status: 'sent', kind: 'privacy_action_required' });
  });

  it('without a link, still points to a WhatsApp invitation, and otherwise stays quiet', async () => {
    const pending = deps(new Error('not an admin'));
    await notifyRequiredCreator(pending.deps, { created: created('invite_pending'), reason: 'invite_pending' });
    expect(pending.sendText.mock.calls[0]?.[1]).toContain('Accept it to join.');
    expect(pending.sendText.mock.calls[0]?.[1]).not.toContain('chat.whatsapp.com');
    const rejected = deps(null);
    await expect(notifyRequiredCreator(rejected.deps, { created: created('provider_rejection'), reason: 'creator_action_required' }))
      .resolves.toEqual({ status: 'skipped', reason: 'no_join_link' });
    expect(rejected.sendText).not.toHaveBeenCalled();
  });

  it('has every notice in the core catalog, with only {title} and {link}', () => {
    const keys = Object.keys(CORE_EN_MESSAGES).filter(key => key.startsWith('subgroup.creatorNotice.'));
    expect(keys).toHaveLength(7);
    for (const key of keys) expect(CORE_EN_MESSAGES[key]!.match(/\{(\w+)\}/g)?.every(token => ['{title}', '{link}'].includes(token))).toBe(true);
  });
});
