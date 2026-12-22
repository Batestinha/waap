import { describe, expect, it, vi } from 'vitest';
import { ManagedCommunitySubgroupProvisioningError } from '../../../../.cache/official-plugin-tests/community-events/node_modules/@wabs/plugin-sdk/dist/community-errors';
import { TransportCommunityLinkPreconditionError } from '../../../../.cache/official-plugin-tests/community-events/node_modules/@wabs/plugin-sdk/dist/transport-errors';
import {
  eventCreatorMembershipPauseKindForFailure,
  renderEventCreatorMembershipNotice
} from '../../../../.cache/official-plugin-tests/community-events/src/creatorMembershipNotice';
import { eventsMessages } from '../../../../.cache/official-plugin-tests/community-events/src/messages';
import {
  EVENT_PROVISIONING_CREATOR_MEMBERSHIP_DELAYS_MS,
  eventCommunityLinkRecoveryRunAt
} from '../../../../.cache/official-plugin-tests/community-events/src/provisioningRecovery';

describe('community event creator membership notice', () => {
  it('uses only structured creator outcomes and precondition reasons', () => {
    const created = {
      chatId: 'event-group@g.us',
      title: 'Bouldering in Sintra',
      requiredCreator: requiredCreatorBinding,
      participants: {
        'creator@lid': {
          statusCode: 403,
          message: 'arbitrary provider text that must not drive behavior',
          isGroupCreator: false,
          isInviteV4Sent: true,
          requiredCreatorMembershipStatus: 'invite_pending' as const
        }
      }
    };
    const failure = new ManagedCommunitySubgroupProvisioningError(
      'reconcile_creator',
      {
        scopeId: 'scope-1',
        parentCommunityWid: 'community@g.us',
        created,
        standaloneRegistered: true,
        attendeesReconciled: false,
        communityLinkConfirmed: false,
        linkedChildRegistered: false
      },
      new TransportCommunityLinkPreconditionError(
        created.chatId,
        'community@g.us',
        'invite_pending',
        'typed invite state'
      )
    );

    expect(eventCreatorMembershipPauseKindForFailure(failure)).toBe('invite_pending');
    expect(eventCreatorMembershipPauseKindForFailure(new Error('private invitation sent')))
      .toBeUndefined();
  });

  it('describes a completed native group invite without claiming an ordinary DM failed', async () => {
    const getGroupInviteCode = vi.fn().mockResolvedValue('invite-code');
    const notice = await renderEventCreatorMembershipNotice({
      context: { getGroupInviteCode },
      t: translate,
      eventId: 'evt-1',
      title: 'Bouldering in Sintra',
      subgroupChatId: 'event-group@g.us',
      kind: 'invite_pending'
    });

    expect(getGroupInviteCode).toHaveBeenCalledWith('event-group@g.us');
    expect(notice.text).toContain('WhatsApp sent you a native invitation');
    expect(notice.text).toContain('group privacy settings prevented the bot from adding you directly');
    expect(notice.text).toContain('save the bot’s number in your contacts');
    expect(notice.text).toContain('https://chat.whatsapp.com/invite-code');
    expect(notice.text).toContain('continue setting up this same event automatically');
    expect(notice.text).toContain('Do not create a new event');
    expect(notice.text).not.toMatch(/message|DM|could not (?:be )?delivered/i);
    expect(notice.idempotencyKey).toBe(
      'community-events:creator-membership-paused:evt-1:event-group@g.us:invite_pending'
    );
  });

  it('points to the already-sent native group invitation when no reusable link can be read', async () => {
    const notice = await renderEventCreatorMembershipNotice({
      context: { getGroupInviteCode: vi.fn().mockResolvedValue(null) },
      t: translate,
      eventId: 'evt-2',
      title: 'Bouldering in Sintra',
      subgroupChatId: 'event-group@g.us',
      kind: 'invite_pending'
    });

    expect(notice.text).toContain('WhatsApp sent you a native invitation');
    expect(notice.text).toContain('group privacy settings prevented the bot from adding you directly');
    expect(notice.text).toContain('Privacy > Groups');
    expect(notice.text).toContain('until you accept that group invitation');
    expect(notice.text).not.toMatch(/message|DM|could not (?:be )?delivered/i);
    expect(notice.text).not.toContain('{groupJoinUrl}');
  });

  it('does not claim an action-required notice until it can include a reusable group link', async () => {
    await expect(renderEventCreatorMembershipNotice({
      context: { getGroupInviteCode: vi.fn().mockResolvedValue(null) },
      t: translate,
      eventId: 'evt-3',
      title: 'Bouldering in Sintra',
      subgroupChatId: 'event-group@g.us',
      kind: 'privacy_action_required'
    })).rejects.toThrow(/no reusable group link/i);
  });

  it('advises privacy changes only for a structured privacy restriction', async () => {
    const notice = await renderEventCreatorMembershipNotice({
      context: { getGroupInviteCode: vi.fn().mockResolvedValue('privacy-link') },
      t: translate,
      eventId: 'evt-privacy',
      title: 'Bouldering in Sintra',
      subgroupChatId: 'event-group@g.us',
      kind: 'privacy_action_required'
    });

    expect(notice.text).toContain('group privacy settings prevented the bot from adding you');
    expect(notice.text).toContain('native group invitation failed before it could be sent');
    expect(notice.text).toContain('save the bot’s number in your contacts');
    expect(notice.text).not.toMatch(/private message|DM/i);
  });

  it('does not claim a privacy fallback invitation was unsent when delivery is uncertain', async () => {
    const notice = await renderEventCreatorMembershipNotice({
      context: { getGroupInviteCode: vi.fn().mockResolvedValue('uncertain-link') },
      t: translate,
      eventId: 'evt-privacy-uncertain',
      title: 'Bouldering in Sintra',
      subgroupChatId: 'event-group@g.us',
      kind: 'privacy_invite_delivery_uncertain'
    });

    expect(notice.text).toContain('delivery of the native group invitation could not be confirmed');
    expect(notice.text).toContain('if it arrived');
    expect(notice.text).toContain('save the bot’s number in your contacts');
    expect(notice.text).not.toContain('failed before it could be sent');
  });

  it.each([
    ['provider_rejection', 'rejected the automatic group-membership operation'],
    ['outcome_ambiguous', 'did not provide a definitive result'],
    ['direct_add_not_observed', 'acknowledged the automatic group addition']
  ] as const)('uses distinct non-privacy copy for %s', async (kind, expectedText) => {
    const notice = await renderEventCreatorMembershipNotice({
      context: { getGroupInviteCode: vi.fn().mockResolvedValue('join-link') },
      t: translate,
      eventId: `evt-${kind}`,
      title: 'Bouldering in Sintra',
      subgroupChatId: 'event-group@g.us',
      kind
    });

    expect(notice.text).toContain(expectedText);
    expect(notice.text).not.toContain('Privacy > Groups');
    expect(notice.text).not.toContain('save the bot’s number');
  });

  it('does not emit a creator-action notice for retryable technical state', () => {
    const created = {
      chatId: 'event-group@g.us',
      title: 'Bouldering in Sintra',
      requiredCreator: requiredCreatorBinding,
      participants: {
        'creator@lid': {
          message: 'parser correlation failed',
          isGroupCreator: false,
          isInviteV4Sent: false,
          requiredCreatorMembershipStatus: 'technical_retry_pending' as const
        }
      }
    };
    const failure = new ManagedCommunitySubgroupProvisioningError(
      'reconcile_creator',
      {
        scopeId: 'scope-1',
        parentCommunityWid: 'community@g.us',
        created,
        standaloneRegistered: true,
        attendeesReconciled: false,
        communityLinkConfirmed: false,
        linkedChildRegistered: false
      },
      new TransportCommunityLinkPreconditionError(
        created.chatId,
        'community@g.us',
        'creator_membership_pending',
        'retryable technical state'
      )
    );

    expect(eventCreatorMembershipPauseKindForFailure(failure)).toBeUndefined();
  });

  it('backs creator membership observation off from one minute to five minutes', () => {
    const now = new Date('2026-08-11T10:00:00.000Z');
    expect(EVENT_PROVISIONING_CREATOR_MEMBERSHIP_DELAYS_MS).toEqual([
      60_000,
      120_000,
      300_000
    ]);
    expect(eventCommunityLinkRecoveryRunAt(
      'creator_membership_verify_only',
      now,
      2
    ).getTime() - now.getTime()).toBe(60_000);
    expect(eventCommunityLinkRecoveryRunAt(
      'creator_membership_verify_only',
      now,
      3
    ).getTime() - now.getTime()).toBe(120_000);
    expect(eventCommunityLinkRecoveryRunAt(
      'creator_membership_verify_only',
      now,
      99
    ).getTime() - now.getTime()).toBe(300_000);
  });
});

const requiredCreatorBinding = {
  identityId: 'identity-creator',
  participantWid: '351900000000@lid',
  evidenceDigest: 'a'.repeat(64)
};

function translate(key: string, variables: Record<string, unknown> = {}): string {
  let text = eventsMessages[key] ?? key;
  for (const [name, value] of Object.entries(variables)) {
    text = text.replaceAll(`{${name}}`, String(value));
  }
  return text;
}
