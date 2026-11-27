import { describe, expect, it, vi } from 'vitest';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { AssistantCommandDiscovery } from '../src/platform/nlAssistant/discoveryCache';
import type { NormalizedMessage } from '../src/platform/transport/transportTypes';

const groupMessage: NormalizedMessage = {
  id: 'request', chatId: 'group@g.us', authorWid: 'requester@c.us', senderWid: 'requester@c.us', fromMe: false,
  body: 'What is available?', mentions: [], links: [], timestamp: new Date(), context: 'group',
  type: 'text', hasMedia: false, raw: {}
};

describe('Assistant command discovery', () => {
  it('loads no inventory for an unchanged follow-up and invalidates on membership revocation', async () => {
    const router = new CommandRouter();
    router.register('example', 'read', { plane: 'group_operation', mutation: 'none' }, async () => ({ handled: true }));
    const loadCommands = vi.fn(() => router.listCommands());
    let revision = 'member';
    const discovery = new AssistantCommandDiscovery(async () => revision);
    const preflight = vi.fn(async () => ({ status: revision === 'member' ? 'needs_input' as const : 'denied' as const }));
    const input = {
      message: groupMessage, loadCommands, plane: 'managed_group' as const,
      actorIdentityId: 'actor', groupId: 'group', scopeId: 'scope', preflight
    };

    expect(await discovery.discover(input)).toHaveLength(1);
    expect(await discovery.discover({ ...input, message: { ...groupMessage, id: 'follow-up', body: 'and earlier?' } })).toHaveLength(1);
    expect(loadCommands).toHaveBeenCalledTimes(1);
    expect(preflight).toHaveBeenCalledTimes(1);

    revision = 'revoked';
    expect(await discovery.discover(input)).toEqual([]);
    expect(loadCommands).toHaveBeenCalledTimes(2);
    expect(preflight).toHaveBeenCalledTimes(2);
  });

  it('scans again after a failed revision read or a different group or actor', async () => {
    const loadCommands = vi.fn(() => []);
    const discovery = new AssistantCommandDiscovery(async actor => {
      if (actor === 'unavailable') throw new Error('database unavailable');
      return 'revision';
    });
    const input = {
      message: groupMessage, loadCommands, plane: 'managed_group' as const,
      actorIdentityId: 'actor', groupId: 'group', scopeId: 'scope'
    };
    await discovery.discover(input);
    await discovery.discover({ ...input, groupId: 'other' });
    await discovery.discover({ ...input, actorIdentityId: 'other' });
    await discovery.discover({ ...input, actorIdentityId: 'unavailable' });
    await discovery.discover({ ...input, actorIdentityId: 'unavailable' });
    expect(loadCommands).toHaveBeenCalledTimes(5);
  });
});
