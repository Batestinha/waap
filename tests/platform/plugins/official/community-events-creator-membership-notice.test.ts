import { describe, expect, it, vi } from 'vitest';
import { ManagedCommunitySubgroupProvisioningError } from '../../../../src/platform/pluginRuntime/runtime/pluginCommunityOperations';
import { TransportCommunityLinkPreconditionError } from '../../../../src/platform/transport/transportErrors';
import {
  eventCreatorMembershipPauseKindForFailure,
  renderEventCreatorMembershipNotice
} from '../../../../src/plugins/official/community-events/creatorMembershipNotice';
import { eventsMessages } from '../../../../src/plugins/official/community-events/messages';
import {
  EVENT_PROVISIONING_CREATOR_MEMBERSHIP_DELAYS_MS,
  eventCommunityLinkRecoveryRunAt
} from '../../../../src/plugins/official/community-events/provisioningRecovery';

describe('community event creator membership notice', () => {
  it('uses only structured creator outcomes and precondition reasons', () => {
    const created = {
      chatId: 'event-group@g.us',
      title: 'Bouldering in Sintra',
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

  it('includes the exact preserved-group join link and prevention guidance', async () => {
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
    expect(notice.text).toContain('WhatsApp group privacy prevented me from adding you automatically');
    expect(notice.text).toContain('https://chat.whatsapp.com/invite-code');
    expect(notice.text).toContain('save the bot’s number in your contacts');
    expect(notice.text).toContain('continue setting up this same event automatically');
    expect(notice.text).toContain('Do not create a new event');
    expect(notice.idempotencyKey).toBe(
      'community-events:creator-membership-paused:evt-1:event-group@g.us:invite_pending'
    );
  });

  it('points to the already-sent private invitation when no reusable link can be read', async () => {
    const notice = await renderEventCreatorMembershipNotice({
      context: { getGroupInviteCode: vi.fn().mockResolvedValue(null) },
      t: translate,
      eventId: 'evt-2',
      title: 'Bouldering in Sintra',
      subgroupChatId: 'event-group@g.us',
      kind: 'invite_pending'
    });

    expect(notice.text).toContain('WhatsApp group privacy prevented me from adding you automatically');
    expect(notice.text).toContain('manually join the already-created group');
    expect(notice.text).toContain('private WhatsApp group invitation has been sent');
    expect(notice.text).not.toContain('{groupJoinUrl}');
  });

  it('does not claim a manual-join notice until it can include a reusable group link', async () => {
    await expect(renderEventCreatorMembershipNotice({
      context: { getGroupInviteCode: vi.fn().mockResolvedValue(null) },
      t: translate,
      eventId: 'evt-3',
      title: 'Bouldering in Sintra',
      subgroupChatId: 'event-group@g.us',
      kind: 'manual_join_pending'
    })).rejects.toThrow(/no reusable group link/i);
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

function translate(key: string, variables: Record<string, unknown> = {}): string {
  let text = eventsMessages[key] ?? key;
  for (const [name, value] of Object.entries(variables)) {
    text = text.replaceAll(`{${name}}`, String(value));
  }
  return text;
}
