import { describe, expect, it, vi } from 'vitest';
import { MockTransportAdapter, type NormalizedMessage, type NormalizedParticipantChangeEvent } from '../support/transportTypes';
import * as productionTransportTypes from '../../src/platform/transport/transportTypes';
import { TRANSPORT_TEXT_CHUNK_CHARACTER_LIMIT } from '../../src/platform/transport/textChunking';
import { BUILTIN_TRANSPORT_PROVIDERS } from '../../src/platform/transport/providerRegistry';

describe('MockTransportAdapter plugin runtime support', () => {
  it('is exposed only through test support', () => {
    expect('MockTransportAdapter' in productionTransportTypes).toBe(false);
    expect(BUILTIN_TRANSPORT_PROVIDERS.map((provider) => provider.id)).not.toContain('mock');
  });

  it('records new group and message operations', async () => {
    const transport = new MockTransportAdapter();

    await expect(transport.createGroup('Created Group', ['user@c.us'])).resolves.toMatchObject({
      chatId: 'mock-created-group-1@g.us',
      title: 'Created Group',
      participants: {
        'user@c.us': {
          statusCode: 200
        }
      }
    });
    await transport.deleteMessage('msg-1');
    await transport.addParticipant('group@g.us', 'user@c.us');
    await transport.promoteParticipant('group@g.us', 'user@c.us');
    await transport.demoteParticipant('group@g.us', 'user@c.us');
    await transport.approveMembershipRequest('group@g.us', 'user@c.us');
    await transport.rejectMembershipRequest('group@g.us', 'user@c.us');
    await transport.setGroupAddMembersAdminsOnly('group@g.us', true);
    await transport.setGroupInviteLinkAdminsOnly('group@g.us', true);
    await transport.setGroupMembershipApprovalMode('group@g.us', true);
    await transport.setGroupDisappearingMessages('group@g.us', 604800);
    await transport.setGroupReportToAdminMode('group@g.us', true);
    await transport.setGroupHistoryShareMode('group@g.us', 'all_member_share');
    await transport.setCommunityMemberAddEveryoneAllowed('community@g.us', true);
    await transport.setCommunityGroupCreateEveryoneAllowed('community@g.us', true);
    await transport.setAccountDisplayName('Bot Platform');
    await transport.setGroupSubject('group@g.us', 'Subject');
    await transport.setGroupDescription('group@g.us', 'Description');
    await transport.setGroupPicture('group@g.us', { filename: 'icon.png', mimeType: 'image/png', buffer: Buffer.from('icon') });
    await transport.deleteGroupPicture('group@g.us');
    await expect(transport.getGroupInviteCode('group@g.us')).resolves.toBe('mock-invite-code');
    await transport.linkCommunityGroup('group@g.us', 'community@g.us');
    await transport.leaveGroup('group@g.us');
    await transport.deleteChat('group@g.us');

    expect(transport.sentMessages.map((entry) => entry.kind)).toEqual([
      'createGroup',
      'deleteMessage',
      'addParticipant',
      'promoteParticipant',
      'demoteParticipant',
      'approveMembershipRequest',
      'rejectMembershipRequest',
      'setGroupAddMembersAdminsOnly',
      'setGroupInviteLinkAdminsOnly',
      'setGroupMembershipApprovalMode',
      'setGroupDisappearingMessages',
      'setGroupReportToAdminMode',
      'setGroupHistoryShareMode',
      'setCommunityMemberAddEveryoneAllowed',
      'setCommunityGroupCreateEveryoneAllowed',
      'setAccountDisplayName',
      'setGroupSubject',
      'setGroupDescription',
      'setGroupPicture',
      'deleteGroupPicture',
      'getGroupInviteCode',
      'linkCommunityGroup',
      'leaveGroup',
      'deleteChat'
    ]);
    expect(transport.sentMessages[0]).toMatchObject({
      payload: { options: undefined }
    });
    await expect(transport.getKnownGroups()).resolves.toContainEqual({
      chatId: 'mock-created-group-1@g.us',
      displayName: 'Created Group'
    });
  });

  it('injects participant change events', async () => {
    const transport = new MockTransportAdapter();
    const onParticipantChange = vi.fn();
    const event: NormalizedParticipantChangeEvent = {
      id: 'event-1',
      chatId: 'group@g.us',
      affectedWids: ['user@c.us'],
      action: 'join',
      timestamp: new Date()
    };

    await transport.start({ onParticipantChange });
    await transport.injectParticipantChange(event);

    expect(onParticipantChange).toHaveBeenCalledWith(event);
  });

  it('splits long text sends like the WhatsApp transport', async () => {
    const transport = new MockTransportAdapter();
    const firstParagraph = 'A'.repeat(TRANSPORT_TEXT_CHUNK_CHARACTER_LIMIT - 10);

    await expect(transport.sendText('group@g.us', `${firstParagraph}\n\nSecond chunk`, {
      quotedMessageId: 'false_group@g.us_source-message_user@c.us'
    })).resolves.toEqual({ messageId: 'true_group@g.us_mock-text-2_bot@mock' });

    expect(transport.sentMessages).toMatchObject([
      {
        chatId: 'group@g.us',
        kind: 'text',
        payload: {
          text: firstParagraph,
          options: { quotedMessageId: 'false_group@g.us_source-message_user@c.us' }
        }
      },
      {
        chatId: 'group@g.us',
        kind: 'text',
        payload: {
          text: 'Second chunk',
          options: { quotedMessageId: 'false_group@g.us_source-message_user@c.us' }
        }
      }
    ]);
  });

  it('seeds and fetches recent chat messages', async () => {
    const transport = new MockTransportAdapter();
    transport.seedChatMessages('group@g.us', [
      message({ id: 'msg-1', timestamp: new Date('2026-06-12T09:00:00.000Z') }),
      message({ id: 'msg-2', fromMe: true, timestamp: new Date('2026-06-12T09:10:00.000Z') }),
      message({ id: 'msg-3', timestamp: new Date('2026-06-12T09:20:00.000Z') })
    ]);

    await expect(transport.getChatMessages('group@g.us', { limit: 2 })).resolves.toMatchObject([
      { id: 'msg-2' },
      { id: 'msg-3' }
    ]);
    await expect(transport.getChatMessages('group@g.us', { fromMe: false })).resolves.toMatchObject([
      { id: 'msg-1' },
      { id: 'msg-3' }
    ]);
  });
});

function message(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    id: 'msg',
    chatId: 'group@g.us',
    authorWid: 'alice@c.us',
    senderWid: 'alice@c.us',
    fromMe: false,
    timestamp: new Date('2026-06-12T09:00:00.000Z'),
    type: 'chat',
    body: 'hello',
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'group',
    ...overrides
  };
}
