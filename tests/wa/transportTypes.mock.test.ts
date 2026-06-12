import { describe, expect, it, vi } from 'vitest';
import { MockTransportAdapter, type NormalizedParticipantChangeEvent } from '../../src/wa/transportTypes';

describe('MockTransportAdapter plugin runtime support', () => {
  it('records new group and message operations', async () => {
    const transport = new MockTransportAdapter();

    await transport.deleteMessage('msg-1');
    await transport.addParticipant('group@g.us', 'user@c.us');
    await transport.promoteParticipant('group@g.us', 'user@c.us');
    await transport.demoteParticipant('group@g.us', 'user@c.us');
    await transport.approveMembershipRequest('group@g.us', 'user@c.us');
    await transport.rejectMembershipRequest('group@g.us', 'user@c.us');
    await transport.setGroupSubject('group@g.us', 'Subject');
    await transport.setGroupDescription('group@g.us', 'Description');

    expect(transport.sentMessages.map((entry) => entry.kind)).toEqual([
      'deleteMessage',
      'addParticipant',
      'promoteParticipant',
      'demoteParticipant',
      'approveMembershipRequest',
      'rejectMembershipRequest',
      'setGroupSubject',
      'setGroupDescription'
    ]);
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
});
