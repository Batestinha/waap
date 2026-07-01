import { describe, expect, it } from 'vitest';
import { deleteGroupForEveryone } from '../../../src/platform/governance/groups/groupLifecycle';
import { MockTransportAdapter } from '../../../src/platform/transport/transportTypes';

describe('deleteGroupForEveryone', () => {
  it('leaves the group and deletes the chat from the bot client', async () => {
    const transport = new MockTransportAdapter('bot@mock', [
      { chatId: 'group@g.us', displayName: 'Managed Group' }
    ]);

    await expect(deleteGroupForEveryone({
      transport,
      chatId: 'group@g.us'
    })).resolves.toMatchObject({
      chatId: 'group@g.us',
      left: true,
      chatDeleted: true
    });

    expect(transport.sentMessages.map((entry) => entry.kind)).toEqual([
      'leaveGroup',
      'deleteChat'
    ]);
    await expect(transport.getKnownGroups()).resolves.toEqual([]);
  });
});
